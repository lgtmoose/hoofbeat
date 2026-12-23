package main

import (
	"bytes"
	"crypto/rand"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	// The server keeps 10,000 characters of the message and the output together.
	keep = 9_900
	// How long to wait for the last output once the command has ended.
	drain = 500 * time.Millisecond
)

func runExec(args []string) int {
	flags := jobFlags("exec")
	noOutput := flags.Bool("no-output", false, "")
	split := slices.Index(args, "--")
	if split < 0 {
		split = len(args)
	}
	words, code, ok := parse(flags, args[:split])
	if !ok {
		return code
	}
	if len(words) != 1 || strings.TrimSpace(words[0]) == "" || split+1 >= len(args) {
		return misuse("Use: hoofbeat exec [options] <job> -- <command…>.")
	}
	job, command, id := words[0], args[split+1:], newID()

	// Signals wait here until the command has started.
	signals := make(chan os.Signal, 16)
	signal.Notify(signals, caught()...)

	c := newClient(flags.Lookup("env").Value.String())
	started := make(chan struct{})
	go func() {
		defer close(started)
		fields := given(flags, "no-output")
		fields.Set("state", "run")
		fields.Set("run", id)
		c.send(job, fields, "")
	}()

	begin := time.Now()
	out := &output{}
	stdout, stderr := os.Stdout, os.Stderr
	if !*noOutput {
		stdout, stderr = out.pipes()
	}
	child, err := start(command, stdout, stderr)
	out.started()
	stop := make(chan struct{}, 1)
	message := ""
	if err != nil {
		code, message = 126, "Can't run "+command[0]+": "+reason(err)
		if errors.Is(err, exec.ErrNotFound) || errors.Is(err, fs.ErrNotExist) {
			code, message = 127, "Command not found: "+command[0]
		}
		fmt.Fprintln(os.Stderr, "hoofbeat: "+short(message))
	} else {
		var ended atomic.Bool
		go forward(signals, child.Process, &ended, stop)
		_ = child.Wait() // The state below says more than the error.
		ended.Store(true)
		code, message = result(child.ProcessState)
	}
	seconds := time.Since(begin).Seconds()

	// A process that the command left behind can keep the output open for days.
	select {
	case <-out.done:
	case <-time.After(drain):
	}
	fields := url.Values{"state": {"ok"}, "run": {id}}
	fields.Set("duration", strconv.FormatFloat(seconds, 'f', 3, 64))
	if code != 0 {
		fields.Set("state", "fail")
		fields.Set("message", message)
	}
	<-started
	c.send(job, fields, out.end())

	// Passing on what such a process prints keeps it alive. Without a reader it would be stopped.
	select {
	case <-out.done:
	case <-stop:
	}
	return code
}

func newID() string {
	id := make([]byte, 16)
	_, _ = rand.Read(id) // It never fails.
	id[6], id[8] = id[6]&0x0f|0x40, id[8]&0x3f|0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}

// start runs the command as a shell would: from any folder in PATH, and scripts without a #! line.
func start(command []string, stdout, stderr *os.File) (*exec.Cmd, error) {
	child := exec.Command(command[0], command[1:]...)
	if errors.Is(child.Err, exec.ErrDot) {
		child.Err = nil
	}
	child.Stdin, child.Stdout, child.Stderr = os.Stdin, stdout, stderr
	err := child.Start()
	if errors.Is(err, syscall.ENOEXEC) {
		return start(append([]string{"/bin/sh", child.Path}, command[1:]...), stdout, stderr)
	}
	return child, err
}

// reason is an error without the name of the program, which its message already has.
func reason(err error) string {
	for inner := errors.Unwrap(err); inner != nil; inner = errors.Unwrap(err) {
		err = inner
	}
	return err.Error()
}

// result is the exit code that a shell would give, and what to say about it.
func result(state *os.ProcessState) (int, string) {
	if status, ok := state.Sys().(syscall.WaitStatus); ok && status.Signaled() {
		s := status.Signal()
		return 128 + int(s), fmt.Sprintf("Stopped by signal %d (%s)", int(s), s)
	}
	return state.ExitCode(), fmt.Sprintf("Exit code %d", state.ExitCode())
}

// caught lists the signals to handle. Those that nohup or a shell's & turned off stay off, for the
// command too. SIGPIPE is only caught so that a closed output doesn't end this process.
func caught() []os.Signal {
	all := []os.Signal{syscall.SIGTERM, syscall.SIGHUP, syscall.SIGINT, syscall.SIGQUIT, syscall.SIGPIPE}
	return slices.DeleteFunc(all, signal.Ignored)
}

func forward(signals chan os.Signal, child *os.Process, ended *atomic.Bool, stop chan struct{}) {
	for s := range signals {
		switch {
		case s == syscall.SIGPIPE:
		case ended.Load():
			select {
			case stop <- struct{}{}:
			default:
			}
		case (s == syscall.SIGINT || s == syscall.SIGQUIT) && hasTerminal():
			// Ctrl+C reached the command already.
		default:
			_ = child.Signal(s)
		}
	}
}

func hasTerminal() bool {
	terminal, err := os.OpenFile("/dev/tty", os.O_RDWR, 0)
	if err != nil {
		return false
	}
	terminal.Close()
	return true
}

// output passes on what the command prints and keeps the end of it.
type output struct {
	relays  sync.WaitGroup
	writers []*os.File
	done    chan struct{}

	mutex sync.Mutex
	kept  []byte
}

// pipes returns where the command writes to. Its own pipes, because Go's would wait for every
// process that the command leaves behind.
func (o *output) pipes() (stdout, stderr *os.File) {
	stdout = o.pipe(os.Stdout)
	// Both to one place, such as 2>&1: one pipe keeps the lines in order.
	first, err1 := os.Stdout.Stat()
	second, err2 := os.Stderr.Stat()
	if err1 == nil && err2 == nil && os.SameFile(first, second) {
		return stdout, stdout
	}
	return stdout, o.pipe(os.Stderr)
}

func (o *output) pipe(to *os.File) *os.File {
	reader, writer, err := os.Pipe()
	if err != nil {
		return to // Too many open files: the command matters more than its output.
	}
	o.writers = append(o.writers, writer)
	o.relays.Go(func() { o.relay(reader, to) })
	return writer
}

// started closes our side of the pipes, so that they end when the command closes them.
func (o *output) started() {
	for _, writer := range o.writers {
		writer.Close()
	}
	o.done = make(chan struct{})
	go func() {
		o.relays.Wait()
		close(o.done)
	}()
}

func (o *output) relay(from, to *os.File) {
	defer from.Close()
	buffer := make([]byte, 32<<10)
	for {
		n, err := from.Read(buffer)
		o.keep(buffer[:n])
		if n > 0 {
			_, failed := to.Write(buffer[:n])
			// Nobody reads our output: the command finds its own closed too. On any other problem,
			// such as a full disk, it goes on.
			if failed != nil && (errors.Is(failed, syscall.EPIPE) || runtime.GOOS == "windows") {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func (o *output) keep(printed []byte) {
	o.mutex.Lock()
	defer o.mutex.Unlock()
	o.kept = append(o.kept, printed...)
	if extra := len(o.kept) - keep - 1; extra > keep {
		o.kept = append(o.kept[:0], o.kept[extra:]...)
	}
}

// end returns the last output from the start of a line: half a line could hold half a secret,
// which the server wouldn't recognise.
func (o *output) end() string {
	o.mutex.Lock()
	defer o.mutex.Unlock()
	if len(o.kept) <= keep {
		return string(o.kept)
	}
	last := o.kept[len(o.kept)-keep-1:]
	// Progress bars start their line again with \r.
	last = last[bytes.IndexAny(last, "\r\n")+1:]
	if len(last) > keep || len(bytes.TrimSpace(last)) == 0 {
		return "[The last line is too long to send]"
	}
	return string(last)
}
