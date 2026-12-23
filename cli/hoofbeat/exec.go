package main

import (
	"bytes"
	"crypto/rand"
	"errors"
	"fmt"
	"io/fs"
	"math"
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
	// How much output may wait for a slow reader before the command has to.
	room = 64 << 10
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
	var received atomic.Int32
	if err != nil {
		code, message = 126, "Can't run "+command[0]+": "+reason(err)
		if errors.Is(err, exec.ErrNotFound) || errors.Is(err, fs.ErrNotExist) {
			code, message = 127, "Command not found: "+command[0]
		}
		fmt.Fprintln(os.Stderr, "hoofbeat: "+short(message))
	} else {
		var ended atomic.Bool
		go forward(signals, child.Process, &ended, &received, stop)
		_ = child.Wait() // The state below says more than the error.
		ended.Store(true)
		out.ended()
		code, message = result(child.ProcessState)
	}
	seconds := time.Since(begin).Seconds()

	// A process that the command left behind can keep the output open for days.
	select {
	case <-out.done:
	case <-time.After(drain):
	}
	if lost := out.lost(); lost != nil {
		// A backup that doesn't fit on the disk is no success, even if the command didn't notice.
		if code == 0 {
			code, message = 1, ""
		}
		message = strings.TrimPrefix(message+". The output can't be written: "+reason(lost), ". ")
		fmt.Fprintln(os.Stderr, "hoofbeat: the output can't be written: "+reason(lost))
	}
	flushed := out.flushed()
	fields := url.Values{"state": {"ok"}, "run": {id}}
	fields.Set("duration", strconv.FormatFloat(seconds, 'f', 3, 64))
	if code != 0 {
		fields.Set("state", "fail")
		fields.Set("message", message)
	}
	<-started
	c.send(job, fields, out.end())

	// Passing on what such a process prints keeps it alive. Without a reader it would be stopped.
	// But a command that was told to end takes us with it, once what it printed is passed on.
	last := out.done
	if s := received.Load(); s != 0 && code == 128+int(s) {
		last = flushed
	}
	select {
	case <-last:
	case <-stop:
	}
	if lost := out.lost(); lost != nil && code == 0 {
		fmt.Fprintln(os.Stderr, "hoofbeat: the output can't be written, after the run was reported: "+reason(lost))
		code = 1
	}
	if err == nil {
		dieLike(child.ProcessState)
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
	all := append([]os.Signal{syscall.SIGTERM, syscall.SIGHUP, syscall.SIGINT, syscall.SIGQUIT, syscall.SIGPIPE}, moreSignals...)
	return slices.DeleteFunc(all, signal.Ignored)
}

func forward(signals chan os.Signal, child *os.Process, ended *atomic.Bool, received *atomic.Int32, stop chan struct{}) {
	for s := range signals {
		if number, ok := s.(syscall.Signal); ok && s != syscall.SIGPIPE && !ended.Load() {
			received.Store(int32(number))
		}
		switch {
		case s == syscall.SIGPIPE:
		case ended.Load():
			select {
			case stop <- struct{}{}:
			default:
			}
		case (s == syscall.SIGINT || s == syscall.SIGQUIT) && inForeground():
			// Ctrl+C on the terminal reached the command already.
		default:
			_ = child.Signal(s)
		}
	}
}

// output passes on what the command prints and keeps the end of it.
type output struct {
	relays  []*relay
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
	r := &relay{from: reader, to: to, room: room}
	r.change = sync.NewCond(&r.mutex)
	o.relays = append(o.relays, r)
	go r.read(o.keep)
	return writer
}

// started closes our side of the pipes, so that they end when the command closes them.
func (o *output) started() {
	for _, writer := range o.writers {
		writer.Close()
	}
	o.done = make(chan struct{})
	var all sync.WaitGroup
	for _, r := range o.relays {
		all.Go(r.write)
	}
	go func() {
		all.Wait()
		close(o.done)
	}()
}

// ended makes room for all that the command left in its pipes, however slowly it is taken from us.
func (o *output) ended() {
	for _, r := range o.relays {
		r.mutex.Lock()
		r.room += 1 << 20 // The most that a pipe holds
		r.change.Broadcast()
		r.mutex.Unlock()
	}
}

// flushed is closed when everything that has been read by now is passed on.
func (o *output) flushed() chan struct{} {
	flushed := make(chan struct{})
	var all sync.WaitGroup
	for _, r := range o.relays {
		r.mutex.Lock()
		until := r.taken
		r.mutex.Unlock()
		all.Go(func() {
			r.mutex.Lock()
			defer r.mutex.Unlock()
			for r.passed < until {
				r.change.Wait()
			}
		})
	}
	go func() {
		all.Wait()
		close(flushed)
	}()
	return flushed
}

// lost is why standard output could not be written, unless its reader just had enough.
func (o *output) lost() error {
	if len(o.relays) == 0 || runtime.GOOS == "windows" {
		return nil
	}
	r := o.relays[0]
	r.mutex.Lock()
	defer r.mutex.Unlock()
	if errors.Is(r.failed, syscall.EPIPE) {
		return nil
	}
	return r.failed
}

// relay passes on one pipe. It reads ahead of what is written, up to room, so that the last lines
// are known in time even if our reader is slow.
type relay struct {
	from, to *os.File
	mutex    sync.Mutex
	change   *sync.Cond
	waiting  []byte
	room     int
	over     bool
	failed   error
	// How many bytes were read, and written or thrown away
	taken, passed int64
}

func (r *relay) read(keep func([]byte)) {
	buffer := make([]byte, 32<<10)
	for {
		n, err := r.from.Read(buffer)
		keep(buffer[:n])
		r.mutex.Lock()
		r.waiting = append(r.waiting, buffer[:n]...)
		r.taken += int64(n)
		r.over = err != nil
		r.change.Broadcast()
		for len(r.waiting) >= r.room {
			r.change.Wait()
		}
		stop := r.over
		r.mutex.Unlock()
		if stop {
			return
		}
	}
}

func (r *relay) write() {
	r.mutex.Lock()
	defer r.mutex.Unlock()
	for {
		for len(r.waiting) == 0 && !r.over {
			r.change.Wait()
		}
		next := r.waiting
		if len(next) == 0 {
			r.from.Close()
			return
		}
		r.waiting = nil
		if r.failed != nil {
			r.passed += int64(len(next))
		}
		r.change.Broadcast()
		if r.failed != nil {
			continue // On a full disk the command goes on, and the run has failed.
		}
		r.mutex.Unlock()
		err := writeAll(r.to, next)
		r.mutex.Lock()
		r.passed += int64(len(next))
		r.change.Broadcast()
		if r.failed = err; errors.Is(err, syscall.EPIPE) || err != nil && runtime.GOOS == "windows" {
			// Nobody reads our output: the command finds its own closed too.
			r.from.Close()
			r.room, r.passed = math.MaxInt/2, math.MaxInt64
			r.change.Broadcast()
			return
		}
	}
}

// writeAll also waits for a full pipe that another program has set not to wait, as Node does.
func writeAll(to *os.File, text []byte) error {
	for {
		n, err := to.Write(text)
		if text = text[n:]; !errors.Is(err, syscall.EAGAIN) {
			return err
		}
		time.Sleep(10 * time.Millisecond)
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
