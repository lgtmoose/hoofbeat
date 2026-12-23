package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// The tests run this binary again as hoofbeat itself.
func TestMain(m *testing.M) {
	if os.Getenv("COUNT_SIGNALS") == "1" {
		signals := make(chan os.Signal, 9)
		signal.Notify(signals, os.Interrupt)
		fmt.Println("ready")
		for end := time.After(time.Second); ; {
			select {
			case <-signals:
				fmt.Println("signal")
			case <-end:
				os.Exit(5)
			}
		}
	}
	if os.Getenv("BE_HOOFBEAT") == "1" {
		if folder := os.Getenv("FAKE_ETC"); folder != "" {
			etc = folder
		}
		os.Exit(run(os.Args[1:]))
	}
	os.Exit(m.Run())
}

type ping struct {
	method, path, body, kind string
	query                    url.Values
}

type server struct {
	*httptest.Server
	mutex  sync.Mutex
	pings  []ping
	answer func(http.ResponseWriter, *http.Request)
}

func newServer(t *testing.T) *server {
	s := &server{}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		s.mutex.Lock()
		s.pings = append(s.pings, ping{r.Method, r.URL.EscapedPath(), string(body), r.Header.Get("Content-Type"), r.URL.Query()})
		answer := s.answer
		s.mutex.Unlock()
		if answer != nil {
			answer(w, r)
			return
		}
		w.WriteHeader(202)
		_, _ = w.Write([]byte("{}"))
	}))
	t.Cleanup(s.Close)
	return s
}

func (s *server) dsn() string { return strings.Replace(s.URL, "://", "://secretkey@", 1) + "/1" }

func (s *server) all() []ping {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	return append([]ping{}, s.pings...)
}

// hoofbeat prepares a call. Settings of this machine don't count, and later settings win.
func hoofbeat(settings []string, args ...string) *exec.Cmd {
	child := exec.Command(os.Args[0], args...)
	child.Env = append(os.Environ(), "BE_HOOFBEAT=1", "HOOFBEAT_DSN=", "HOOFBEAT_ENV=", "GORACE=atexit_sleep_ms=0")
	child.Env = append(child.Env, settings...)
	return child
}

type outcome struct {
	stdout, stderr string
	code           int
	took           time.Duration
}

func finish(t *testing.T, child *exec.Cmd) outcome {
	t.Helper()
	var stdout, stderr bytes.Buffer
	if child.Stdout == nil {
		child.Stdout = &stdout
	}
	if child.Stderr == nil {
		child.Stderr = &stderr
	}
	begin := time.Now()
	err := child.Run()
	var exit *exec.ExitError
	if err != nil && !errors.As(err, &exit) {
		t.Fatal(err)
	}
	return outcome{stdout.String(), stderr.String(), shellCode(child), time.Since(begin)}
}

// shellCode is what $? would be: a process that ended by a signal has no exit code.
func shellCode(child *exec.Cmd) int {
	code, _ := result(child.ProcessState)
	return code
}

func equal[T comparable](t *testing.T, what string, got, want T) {
	t.Helper()
	if got != want {
		t.Errorf("%s:\n got %v\nwant %v", what, got, want)
	}
}

func contains(t *testing.T, text, part string) {
	t.Helper()
	if !strings.Contains(text, part) {
		t.Errorf("%q is missing in:\n%s", part, text)
	}
}

func TestPing(t *testing.T) {
	s := newServer(t)
	settings := []string{"HOOFBEAT_DSN=" + s.dsn(), "HOOFBEAT_ENV=staging"}
	equal(t, "code", finish(t, hoofbeat(settings, "ping", "a job/x", "fail", "--message", "no disk")).code, 0)
	equal(t, "code", finish(t, hoofbeat(settings, "ping", "--env", "qa", "b", "--grace", "0")).code, 0)
	pings := s.all()
	equal(t, "path", pings[0].path, "/p/secretkey/a%20job%2Fx")
	equal(t, "query", pings[0].query.Encode(), "env=staging&state=fail")
	equal(t, "body", pings[0].body, "no disk")
	equal(t, "query", pings[1].query.Encode(), "env=qa&grace=0&state=ok")
}

func TestWrongUsage(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "ran")
	for _, args := range [][]string{
		{}, {"nonsense"}, {"ping"}, {"ping", "a", "ok", "b"}, {"exec", "job", "touch", marker},
		{"exec", "job", "--"}, {"exec", "--", "touch", marker}, {"exec", "", "--", "touch", marker},
		{"exec", "--nonsense", "job", "--", "touch", marker}, {"exec", "--limit", "2h", "job", "--", "touch", marker},
		{"discover", "job"}, {"discover", "--apply", "--undo"},
	} {
		got := finish(t, hoofbeat(nil, args...))
		equal(t, strings.Join(args, " "), got.code, 2)
		contains(t, got.stderr, "See: hoofbeat help")
	}
	if _, err := os.Stat(marker); err == nil {
		t.Error("the command ran")
	}
}

func TestHelpAndVersion(t *testing.T) {
	for _, args := range [][]string{{"help"}, {"--help"}, {"exec", "--help"}, {"ping", "-h"}, {"discover", "-h"}} {
		got := finish(t, hoofbeat(nil, args...))
		equal(t, "help", got.stdout, help)
		equal(t, "code", got.code, 0)
	}
	equal(t, "code", finish(t, hoofbeat(nil, "version")).code, 0)
}
