//go:build unix

package main

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestExecReportsARun(t *testing.T) {
	s := newServer(t)
	got := finish(t, hoofbeat([]string{"HOOFBEAT_DSN=" + s.dsn()}, "exec", "--schedule", "0 2 * * *",
		"--timezone", "Europe/Paris", "--grace", "60", "--limit", "90", "--failures", "2", "backup", "--",
		"sh", "-c", "echo out; echo err >&2; sleep .1; exit 3"))
	equal(t, "code", got.code, 3)
	equal(t, "stdout", got.stdout, "out\n")
	equal(t, "stderr", got.stderr, "err\n")

	pings := s.all()
	equal(t, "pings", len(pings), 2)
	begin, end := pings[0], pings[1]
	id := begin.query.Get("run")
	if !regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`).MatchString(id) {
		t.Errorf("not a UUID: %s", id)
	}
	begin.query.Del("run")
	equal(t, "start", begin.query.Encode(),
		"env=production&failures=2&grace=60&limit=90&schedule=0+2+%2A+%2A+%2A&state=run&timezone=Europe%2FParis")
	seconds, _ := strconv.ParseFloat(end.query.Get("duration"), 64)
	if seconds < 0.1 || seconds > 5 {
		t.Errorf("duration: %v", seconds)
	}
	end.query.Del("duration")
	equal(t, "end", end.query.Encode(), "env=production&message=Exit+code+3&run="+id+"&state=fail")
	equal(t, "method", end.method, "POST")
	equal(t, "path", end.path, "/p/secretkey/backup")
	equal(t, "type", end.kind, "text/plain")
	if end.body != "out\nerr\n" && end.body != "err\nout\n" {
		t.Errorf("output: %q", end.body)
	}
}

func TestExecPassesOnTheExitCode(t *testing.T) {
	folder := t.TempDir()
	script := filepath.Join(folder, "script")
	if err := os.WriteFile(script, []byte("exit $1"), 0o755); err != nil {
		t.Fatal(err)
	}
	plain := filepath.Join(folder, "plain")
	if err := os.WriteFile(plain, []byte("exit 0"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		command []string
		code    int
		message string
	}{
		{[]string{"true"}, 0, ""},
		{[]string{"sh", "-c", "exit 255"}, 255, "Exit code 255"},
		{[]string{"sh", "-c", "kill -9 $$"}, 137, "Stopped by signal 9 (killed)"},
		{[]string{"no-such-command"}, 127, "Command not found: no-such-command"},
		{[]string{folder + "/none"}, 127, "Command not found: " + folder + "/none"},
		{[]string{plain}, 126, "Can't run " + plain + ": permission denied"},
		// Without a #! line. A shell would run it too.
		{[]string{script, "7"}, 7, "Exit code 7"},
	} {
		s := newServer(t)
		got := finish(t, hoofbeat([]string{"HOOFBEAT_DSN=" + s.dsn()}, append([]string{"exec", "job", "--"}, test.command...)...))
		equal(t, "code", got.code, test.code)
		equal(t, "pings", len(s.all()), 2)
		equal(t, "message", s.all()[1].query.Get("message"), test.message)
	}
}

func TestExecRunsWithoutAServer(t *testing.T) {
	// Takes connections and never answers.
	silent, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer silent.Close()
	for _, test := range []struct{ dsn, warning string }{
		{"", "HOOFBEAT_DSN is not set"},
		{"nonsense", "not a valid address"},
		{"http://secretkey%zz@host/1", "not a valid address"},
		{"http://secretkey@127.0.0.1:1/1", "can't be reached"},
		{"http://secretkey@" + silent.Addr().String() + "/1", "can't be reached"},
	} {
		got := finish(t, hoofbeat([]string{"HOOFBEAT_DSN=" + test.dsn}, "exec", "job", "--", "sh", "-c", "echo ran; exit 4"))
		equal(t, "code", got.code, 4)
		equal(t, "stdout", got.stdout, "ran\n")
		contains(t, got.stderr, test.warning)
		equal(t, "warnings", strings.Count(got.stderr, "\n"), 1)
		if strings.Contains(got.stderr, "secretkey") {
			t.Errorf("the key is shown: %s", got.stderr)
		}
		if got.took > 10*time.Second {
			t.Errorf("took %v", got.took)
		}
	}
}

func TestExecRetries(t *testing.T) {
	for _, test := range []struct{ status, pings int }{{500, 4}, {503, 4}, {400, 2}, {404, 2}, {301, 2}, {308, 2}} {
		s := newServer(t)
		s.mutex.Lock()
		s.answer = func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Location", s.URL+"/elsewhere")
			w.WriteHeader(test.status)
			_, _ = io.WriteString(w, "about \x1b[31m"+r.URL.Path)
		}
		s.mutex.Unlock()
		got := finish(t, hoofbeat([]string{"HOOFBEAT_DSN=" + s.dsn()}, "exec", "job", "--", "sh", "-c", "exit 1"))
		equal(t, "code", got.code, 1)
		equal(t, "pings after "+strconv.Itoa(test.status), len(s.all()), test.pings)
		for _, ping := range s.all() {
			equal(t, "method", ping.method, "POST")
		}
		contains(t, got.stderr, strconv.Itoa(test.status))
		equal(t, "warnings", strings.Count(got.stderr, "\n"), 1)
		if strings.ContainsAny(got.stderr, "\x1b") || strings.Contains(got.stderr, "secretkey") {
			t.Errorf("unsafe: %q", got.stderr)
		}
	}
}

func TestExecSendsTheEndOfTheOutput(t *testing.T) {
	for _, test := range []struct{ command, end string }{
		{"seq 1 100000; echo last", "\n100000\nlast\n"},
		{"head -c 50000 /dev/zero | tr '\\0' x; echo; echo short", "short\n"},
		{"head -c 50000 /dev/zero | tr '\\0' x; echo", "[The last line is too long to send]"},
		{"head -c 50000 /dev/zero | tr '\\0' x", "[The last line is too long to send]"},
	} {
		s := newServer(t)
		got := finish(t, hoofbeat([]string{"HOOFBEAT_DSN=" + s.dsn()}, "exec", "job", "--", "sh", "-c", test.command))
		if len(got.stdout) < 50_000 {
			t.Errorf("only %d bytes were passed on", len(got.stdout))
		}
		body := s.all()[1].body
		if len(body) > keep || !strings.HasSuffix(body, test.end) || strings.Contains(body, "xxx") {
			t.Errorf("%d bytes: %.50q…", len(body), body)
		}
		if first, _, _ := strings.Cut(body, "\n"); strings.HasPrefix(test.command, "seq") && len(first) != 5 {
			t.Errorf("starts in the middle of a line: %q", first)
		}
	}
	// Exactly as much as is kept, and one byte more
	for extra := range 2 {
		out := &output{}
		out.keep([]byte("first\n" + strings.Repeat("y", keep-6+extra)))
		equal(t, "whole", strings.HasPrefix(out.end(), "first"), extra == 0)
	}
}

func TestExecNoOutput(t *testing.T) {
	s := newServer(t)
	got := finish(t, hoofbeat([]string{"HOOFBEAT_DSN=" + s.dsn()}, "exec", "--no-output", "job", "--", "echo", "private"))
	equal(t, "stdout", got.stdout, "private\n")
	equal(t, "body", s.all()[1].body, "")
	if s.all()[0].query.Has("no-output") {
		t.Error("the option was sent")
	}
}

func TestExecKeepsTheOrderOfOneOutput(t *testing.T) {
	file, err := os.Create(filepath.Join(t.TempDir(), "log"))
	if err != nil {
		t.Fatal(err)
	}
	child := hoofbeat(nil, "exec", "job", "--", "sh", "-c", "for i in 1 2 3 4 5 6 7 8 9; do echo o$i; echo e$i >&2; done")
	child.Env = append(child.Env, "HOOFBEAT_DSN="+newServer(t).dsn())
	child.Stdout, child.Stderr = file, file
	finish(t, child)
	text, _ := os.ReadFile(file.Name())
	equal(t, "log", string(text), "o1\ne1\no2\ne2\no3\ne3\no4\ne4\no5\ne5\no6\ne6\no7\ne7\no8\ne8\no9\ne9\n")
}

func TestExecPassesOnSignals(t *testing.T) {
	for _, s := range []syscall.Signal{syscall.SIGTERM, syscall.SIGHUP, syscall.SIGINT, syscall.SIGQUIT, syscall.SIGUSR1, syscall.SIGUSR2} {
		received := newServer(t)
		child := hoofbeat([]string{"HOOFBEAT_DSN=" + received.dsn()}, "exec", "job", "--", "sh", "-c", "echo ready; exec sleep 20")
		child.SysProcAttr = &syscall.SysProcAttr{Setsid: true} // No terminal
		stdout, _ := child.StdoutPipe()
		if err := child.Start(); err != nil {
			t.Fatal(err)
		}
		if _, err := bufio.NewReader(stdout).ReadString('\n'); err != nil {
			t.Fatal(err)
		}
		_ = child.Process.Signal(s)
		_ = child.Wait()
		equal(t, "code", shellCode(child), 128+int(s))
		// Then a shell also stops the script around it.
		if s == syscall.SIGINT || s == syscall.SIGTERM || s == syscall.SIGHUP {
			equal(t, "ended by the signal", child.ProcessState.Sys().(syscall.WaitStatus).Signaled(), true)
		}
		contains(t, received.all()[1].query.Get("message"), "Stopped by signal "+strconv.Itoa(int(s)))
	}
}

func TestExecRespectsNohup(t *testing.T) {
	child := hoofbeat([]string{"HOOFBEAT_DSN=" + newServer(t).dsn()}, "exec", "job", "--", "sh", "-c", "echo ready; sleep 1; echo survived")
	child.Args = append([]string{"sh", "-c", `trap "" HUP; exec "$0" "$@"`}, child.Args...)
	child.Path = "/bin/sh"
	stdout, _ := child.StdoutPipe()
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	reader := bufio.NewReader(stdout)
	_, _ = reader.ReadString('\n')
	_ = child.Process.Signal(syscall.SIGHUP)
	rest, _ := io.ReadAll(reader)
	_ = child.Wait()
	equal(t, "code", shellCode(child), 0)
	equal(t, "output", string(rest), "survived\n")
}

func TestExecDoesNotWaitForADaemonToReport(t *testing.T) {
	s := newServer(t)
	lived := filepath.Join(t.TempDir(), "lived")
	child := hoofbeat([]string{"HOOFBEAT_DSN=" + s.dsn()}, "exec", "job", "--", "sh", "-c",
		"(sleep 2; echo late; echo later; touch "+lived+") & echo started")
	stdout, _ := child.StdoutPipe()
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(1300 * time.Millisecond)
	equal(t, "pings before the daemon ends", len(s.all()), 2)
	text, _ := io.ReadAll(stdout)
	_ = child.Wait()
	equal(t, "stdout", string(text), "started\nlate\nlater\n")
	equal(t, "report", s.all()[1].body, "started\n")
	if _, err := os.Stat(lived); err != nil {
		t.Error("the daemon was stopped")
	}
}

func TestExecWithAClosedOutput(t *testing.T) {
	s := newServer(t)
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	reader.Close()
	child := hoofbeat([]string{"HOOFBEAT_DSN=" + s.dsn()}, "exec", "job", "--", "yes")
	child.Stdout = writer
	got := finish(t, child)
	equal(t, "code", got.code, 128+int(syscall.SIGPIPE))
	equal(t, "pings", len(s.all()), 2)
	equal(t, "state", s.all()[1].query.Get("state"), "fail")
}

func TestExecWithAFullDisk(t *testing.T) {
	full, err := os.OpenFile("/dev/full", os.O_WRONLY, 0)
	if err != nil {
		t.Skip("there is no /dev/full")
	}
	defer full.Close()
	for _, test := range []struct {
		command string
		code    int
		message string
	}{
		{"seq 1 100000 && echo survived >&2", 1, "The output can't be written: no space left on device"},
		{"seq 1 100000; exit 9", 9, "Exit code 9. The output can't be written: no space left on device"},
		{"echo short", 1, "The output can't be written: no space left on device"},
	} {
		s := newServer(t)
		child := hoofbeat([]string{"HOOFBEAT_DSN=" + s.dsn()}, "exec", "job", "--", "sh", "-c", test.command)
		child.Stdout = full
		got := finish(t, child)
		equal(t, "code", got.code, test.code)
		contains(t, got.stderr, "no space left on device")
		equal(t, "survived", strings.Contains(got.stderr, "survived"), strings.Contains(test.command, "survived"))
		equal(t, "state", s.all()[1].query.Get("state"), "fail")
		equal(t, "message", s.all()[1].query.Get("message"), test.message)
	}
}

func TestExecReportsTheLastLinesToASlowReader(t *testing.T) {
	s := newServer(t)
	// More than our output takes while nobody reads it, but the command can still end.
	child := hoofbeat([]string{"HOOFBEAT_DSN=" + s.dsn()}, "exec", "job", "--", "sh", "-c", "seq 1 27000; echo the reason; exit 1")
	stdout, _ := child.StdoutPipe()
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	for end := time.Now().Add(10 * time.Second); len(s.all()) < 2 && time.Now().Before(end); {
		time.Sleep(20 * time.Millisecond)
	}
	if pings := s.all(); len(pings) != 2 || !strings.HasSuffix(pings[1].body, "\n27000\nthe reason\n") {
		t.Errorf("the last lines are missing in %d pings", len(pings))
	}
	text, _ := io.ReadAll(stdout)
	_ = child.Wait()
	equal(t, "bytes passed on", len(text), 150894+len("the reason\n"))
}

// onATerminal prepares a shell command on a new terminal, where $0 is this program.
func onATerminal(t *testing.T, s *server, command string) *exec.Cmd {
	if runtime.GOOS != "linux" {
		t.Skip("script has other options here")
	}
	child := hoofbeat([]string{"HOOFBEAT_DSN=" + s.dsn()})
	child.Path = "/usr/bin/script"
	child.Args = []string{"script", "-qec", "exec bash -c " + alwaysQuote(command) + " " + os.Args[0], "/dev/null"}
	return child
}

func TestExecLeavesCtrlCToTheTerminal(t *testing.T) {
	s := newServer(t)
	child := onATerminal(t, s, `exec "$0" exec job -- env COUNT_SIGNALS=1 "$0"`)
	stdin, _ := child.StdinPipe()
	stdout, _ := child.StdoutPipe()
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	reader := bufio.NewReader(stdout)
	_, _ = reader.ReadString('\n')
	_, _ = stdin.Write([]byte{3})
	rest, _ := io.ReadAll(reader)
	_ = child.Wait()
	equal(t, "code", shellCode(child), 5)
	equal(t, "signals", strings.Count(string(rest), "signal"), 1)
	equal(t, "message", s.all()[1].query.Get("message"), "Exit code 5")
}

func TestExecPassesOnASignalInTheBackgroundOfATerminal(t *testing.T) {
	s := newServer(t)
	child := onATerminal(t, s, `set -m; "$0" exec job -- env COUNT_SIGNALS=1 "$0" & sleep .5; kill -INT $!; wait $!`)
	got := finish(t, child)
	equal(t, "code", got.code, 5)
	equal(t, "signals", strings.Count(got.stdout, "signal"), 1)
}

func TestCtrlCStopsTheScriptAroundIt(t *testing.T) {
	s := newServer(t)
	child := onATerminal(t, s, `for i in 1 2 3; do "$0" exec job -- sh -c "echo round; exec sleep 1"; done`)
	stdin, _ := child.StdinPipe()
	stdout, _ := child.StdoutPipe()
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	reader := bufio.NewReader(stdout)
	_, _ = reader.ReadString('\n')
	_, _ = stdin.Write([]byte{3})
	rest, _ := io.ReadAll(reader)
	_ = child.Wait()
	equal(t, "more rounds", strings.Count(string(rest), "round"), 0)
	equal(t, "pings", len(s.all()), 2)
}

func TestExecNoticesLostOutputAfterTheReport(t *testing.T) {
	full, err := os.OpenFile("/dev/full", os.O_WRONLY, 0)
	if err != nil {
		t.Skip("there is no /dev/full")
	}
	defer full.Close()
	s := newServer(t)
	child := hoofbeat([]string{"HOOFBEAT_DSN=" + s.dsn()}, "exec", "job", "--", "sh", "-c", "(sleep 1.5; echo late) &")
	child.Stdout = full
	got := finish(t, child)
	equal(t, "code", got.code, 1)
	equal(t, "report", s.all()[1].query.Get("state"), "ok")
	contains(t, got.stderr, "after the run was reported")
}

func TestExecWaitsForAFullPipeThatDoesNotWait(t *testing.T) {
	var pipe [2]int
	if err := syscall.Pipe(pipe[:]); err != nil {
		t.Fatal(err)
	}
	reader, writer := os.NewFile(uintptr(pipe[0]), "reader"), os.NewFile(uintptr(pipe[1]), "writer")
	child := hoofbeat([]string{"HOOFBEAT_DSN=" + newServer(t).dsn()}, "exec", "job", "--", "sh", "-c", "echo ready; sleep .3; seq 1 50000")
	child.Stdout = writer
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	_, _ = reader.Read(make([]byte, 6))
	// Go would notice it at the start, so it comes later.
	if err := syscall.SetNonblock(pipe[1], true); err != nil {
		t.Fatal(err)
	}
	writer.Close()
	time.Sleep(time.Second)
	text, _ := io.ReadAll(reader)
	_ = child.Wait()
	equal(t, "code", shellCode(child), 0)
	equal(t, "bytes", len(text), 288894)
}

func TestExecEndsWithACommandThatWasToldToEnd(t *testing.T) {
	s := newServer(t)
	child := hoofbeat([]string{"HOOFBEAT_DSN=" + s.dsn()}, "exec", "job", "--", "sh", "-c", "echo ready; sleep 8; echo x")
	stdout, _ := child.StdoutPipe()
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	_, _ = bufio.NewReader(stdout).ReadString('\n')
	begin := time.Now()
	_ = child.Process.Signal(syscall.SIGTERM)
	_ = child.Wait()
	if took := time.Since(begin); took > 4*time.Second {
		t.Errorf("took %v", took)
	}
	equal(t, "code", shellCode(child), 143)
	equal(t, "pings", len(s.all()), 2)
}

func TestExecPassesOnAllOutputOfACommandThatWasToldToEnd(t *testing.T) {
	s := newServer(t)
	child := hoofbeat([]string{"HOOFBEAT_DSN=" + s.dsn()}, "exec", "job", "--", "sh", "-c", "seq 1 27000; echo ready >&2; sleep 8; echo x")
	stdout, _ := child.StdoutPipe()
	stderr, _ := child.StderrPipe()
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	_, _ = bufio.NewReader(stderr).ReadString('\n')
	begin := time.Now()
	_ = child.Process.Signal(syscall.SIGTERM)
	time.Sleep(1500 * time.Millisecond)
	text, _ := io.ReadAll(stdout)
	_ = child.Wait()
	equal(t, "bytes", len(text), 150894)
	equal(t, "code", shellCode(child), 143)
	if took := time.Since(begin); took > 5*time.Second {
		t.Errorf("took %v", took)
	}
}

func TestAClosedOutputNeverHoldsUpTheReader(t *testing.T) {
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGPIPE)
	defer signal.Stop(signals)
	theirs, ours, _ := os.Pipe()
	theirs.Close()
	out := &output{}
	writer := out.pipe(ours)
	_, _ = writer.WriteString("x")
	out.started()
	<-out.done
	out.ended()
	if out.relays[0].room < 0 {
		t.Error("the room is negative")
	}
	<-out.flushed()
}
