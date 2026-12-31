package hoofbeat_test

// Against a real HTTP server that misbehaves.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"reflect"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	hoofbeat "github.com/lgtmoose/hoofbeat/sdks/go"
)

type body = map[string]any

// receiver keeps what it gets, and answers in the way that mode says.
type receiver struct {
	*httptest.Server
	mu       sync.Mutex
	mode     string
	runDelay time.Duration
	paths    []string
	bodies   []body
}

func start(t *testing.T) *receiver {
	r := &receiver{mode: "202"}
	r.Server = httptest.NewServer(r)
	t.Cleanup(func() {
		r.CloseClientConnections()
		r.Close()
	})
	hoofbeat.Init(hoofbeat.Options{DSN: r.dsn(), Env: "test"})
	return r
}

func (r *receiver) dsn() string { return strings.Replace(r.URL, "://", "://key@", 1) + "/1" }

func (r *receiver) set(mode string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.mode, r.paths, r.bodies = mode, nil, nil
}

func (r *receiver) ServeHTTP(w http.ResponseWriter, request *http.Request) {
	sent := body{}
	data, _ := io.ReadAll(request.Body)
	if json.Unmarshal(data, &sent) != nil { // Only a redirect that is followed has no body.
		sent["state"] = request.Method
	}
	r.mu.Lock()
	mode, delay := r.mode, r.runDelay
	r.mu.Unlock()
	if sent["state"] == "run" {
		time.Sleep(delay)
	}
	r.mu.Lock()
	r.paths, r.bodies = append(r.paths, request.URL.EscapedPath()), append(r.bodies, sent)
	r.mu.Unlock()
	drip := func(first string) {
		connection, _, _ := w.(http.Hijacker).Hijack()
		defer connection.Close()
		for _, err := io.WriteString(connection, first); err == nil; _, err = io.WriteString(connection, "x") {
			time.Sleep(100 * time.Millisecond)
		}
	}
	switch mode {
	case "hang":
		<-request.Context().Done()
	case "rubbish":
		connection, _, _ := w.(http.Hijacker).Hijack()
		_, _ = connection.Write([]byte("\x00\xff nonsense\r\n\r\n"))
		connection.Close()
	case "drip-head":
		drip("HTTP/1.1 200 OK\r\nx: ")
	case "drip-body":
		drip("HTTP/1.1 200 OK\r\ncontent-length: 1000000\r\n\r\n")
	default:
		status, _ := strconv.Atoi(mode)
		w.Header().Set("Location", "/p/key/moved")
		w.WriteHeader(status)
		_, _ = w.Write([]byte("\xff<html>"))
	}
}

func (r *receiver) states() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	states := []string{}
	for _, sent := range r.bodies {
		if state, ok := sent["state"].(string); ok {
			states = append(states, state)
		}
	}
	return states
}

// count is of the errors with this message, which must be one that no other test has. An earlier test's report that is tried again can arrive
// here too, when this server got the port of that one.
func (r *receiver) count(message string) int {
	found := 0
	for _, sent := range r.errors() {
		if sent["exception.message"] == message {
			found++
		}
	}
	return found
}

func (r *receiver) errors() []map[string]string {
	r.mu.Lock()
	defer r.mu.Unlock()
	found := []map[string]string{}
	for _, sent := range r.bodies {
		if sent["resourceLogs"] == nil {
			continue
		}
		scope := sent["resourceLogs"].([]any)[0].(body)["scopeLogs"].([]any)[0].(body)
		values := map[string]string{}
		for _, one := range scope["logRecords"].([]any)[0].(body)["attributes"].([]any) {
			values[one.(body)["key"].(string)] = one.(body)["value"].(body)["stringValue"].(string)
		}
		found = append(found, values)
	}
	return found
}

func equal(t *testing.T, got, want any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}
}

func contains(t *testing.T, text string, parts ...string) {
	t.Helper()
	for _, part := range parts {
		if !strings.Contains(text, part) {
			t.Errorf("%q is not in:\n%s", part, text)
		}
	}
}

func succeed(context.Context) error { return nil }

func TestSuccess(t *testing.T) {
	r := start(t)
	type key struct{}
	ctx := context.WithValue(context.Background(), key{}, 7)
	options := hoofbeat.JobOptions{Schedule: "0 2 * * *", Grace: hoofbeat.Number(0)}
	err := hoofbeat.Beat(ctx, "nightly report/é", options, func(got context.Context) error {
		equal(t, got.Value(key{}), 7)
		return nil
	})
	equal(t, err, nil)
	equal(t, r.paths[0], "/p/key/nightly%20report%2F%C3%A9")
	run := r.bodies[0]["run"]
	equal(t, len(run.(string)), 36)
	equal(t, r.bodies, []body{
		{"env": "test", "state": "run", "run": run, "schedule": "0 2 * * *", "grace": 0.0},
		{"env": "test", "state": "ok", "run": run},
	})
}

func TestNumbers(t *testing.T) {
	r := start(t)
	options := hoofbeat.JobOptions{Rules: "rows > 0"}
	work := func(failure error) func(context.Context) error {
		return func(ctx context.Context) error {
			var all sync.WaitGroup
			for _, name := range []string{"rows", "queue"} {
				all.Add(1)
				go func(name string) {
					defer all.Done()
					hoofbeat.SetNumber(ctx, name, 2)
				}(name)
			}
			all.Wait()
			hoofbeat.SetNumber(ctx, "share", math.NaN())
			return failure
		}
	}
	equal(t, hoofbeat.Beat(context.Background(), "job", options, work(nil)), nil)
	run := r.bodies[0]["run"]
	equal(t, r.bodies, []body{
		{"env": "test", "state": "run", "run": run, "rules": "rows > 0"},
		{"env": "test", "state": "ok", "run": run, "numbers": body{"rows": 2.0, "queue": 2.0, "share": "NaN"}},
	})

	r.set("202")
	_ = hoofbeat.Beat(context.Background(), "job", options, work(errors.New("no disk")))
	for _, sent := range r.bodies {
		equal(t, sent["numbers"], nil)
	}

	r.set("202")
	hoofbeat.Ping("job", hoofbeat.PingOptions{Numbers: map[string]float64{"rows": 0}})
	equal(t, r.bodies[0]["numbers"], body{"rows": 0.0})
	hoofbeat.SetNumber(context.Background(), "rows", 1) // Outside a job, it only warns.

	var none context.Context
	hoofbeat.SetNumber(none, "rows", 1)
	equal(t, hoofbeat.Beat(none, "job", hoofbeat.JobOptions{}, succeed), nil)
}

func TestFailure(t *testing.T) {
	r := start(t)
	ctx, cancel := context.WithCancel(context.Background())
	cause := &fs.PathError{Op: "open", Path: "x", Err: errors.New("no disk")}
	failure := fmt.Errorf("import: %w", cause)
	err := hoofbeat.Beat(ctx, "job", hoofbeat.JobOptions{}, func(context.Context) error {
		cancel() // The report must still arrive.
		return failure
	})
	if err != failure {
		t.Errorf("got %v", err)
	}
	equal(t, r.states(), []string{"run", "fail"})
	sent := r.errors()[0]
	equal(t, sent["exception.type"], "*fs.PathError")
	equal(t, sent["exception.message"], "import: open x: no disk")
	equal(t, sent["hoofbeat.job"], "job")
	for _, ping := range r.bodies { // The error itself doesn't wait for the start.
		if ping["state"] != nil {
			equal(t, any(sent["hoofbeat.run"]), ping["run"])
		}
	}
	contains(t, sent["exception.stacktrace"], "Caused by: *errors.errorString: no disk")
}

func explode(context.Context) error { panic(errors.New("boom")) }

func TestPanicGoesOn(t *testing.T) {
	r := start(t)
	value := errors.New("same")
	func() {
		defer func() { equal(t, recover() == any(value), true) }()
		_ = hoofbeat.Beat(context.Background(), "job", hoofbeat.JobOptions{}, func(context.Context) error { panic(value) })
	}()
	func() {
		defer func() { contains(t, fmt.Sprint(recover()), "nil pointer") }()
		_ = hoofbeat.Beat(context.Background(), "job", hoofbeat.JobOptions{}, nil)
	}()
	equal(t, r.states(), []string{"run", "fail", "run", "fail"})
	stack := r.errors()[0]["exception.stacktrace"]
	if !strings.HasPrefix(stack, "github.com/lgtmoose/hoofbeat/sdks/go_test.TestPanicGoesOn.") {
		t.Errorf("the stack doesn't start where it panicked:\n%s", stack)
	}
}

func TestGoexit(t *testing.T) {
	r := start(t)
	done := make(chan bool)
	go func() {
		defer close(done)
		_ = hoofbeat.Beat(context.Background(), "job", hoofbeat.JobOptions{}, func(context.Context) error {
			runtime.Goexit()
			return nil
		})
		t.Error("the goroutine went on")
	}()
	<-done
	equal(t, r.states(), []string{"run", "fail"})
}

// The program of the tests below, in a process of its own.
func TestMain(m *testing.M) {
	switch os.Getenv("HOOFBEAT_TEST") {
	case "panic":
		_ = hoofbeat.Beat(context.Background(), "job", hoofbeat.JobOptions{}, explode)
	case "ping":
		for i := 0; i < 3; i++ {
			hoofbeat.Ping("job", hoofbeat.PingOptions{})
		}
	default:
		os.Exit(m.Run())
	}
}

func program(name, dsn string) (string, error) {
	command := exec.Command(os.Args[0])
	command.Env = append(os.Environ(), "HOOFBEAT_TEST="+name, "HOOFBEAT_DSN="+dsn)
	output, err := command.CombinedOutput()
	return string(output), err
}

func TestPanicEndsTheProgram(t *testing.T) {
	r := start(t)
	output, err := program("panic", r.dsn())
	contains(t, fmt.Sprint(err), "exit status 2")
	contains(t, output, "panic: boom", "hoofbeat_test.go", "explode")
	equal(t, r.states(), []string{"run", "fail"})
}

func TestWarnings(t *testing.T) {
	r := start(t)
	output, _ := program("ping", "")
	equal(t, strings.Count(output, "HOOFBEAT_DSN is not set"), 1)
	r.set("401")
	output, _ = program("ping", strings.Replace(r.dsn(), "key", "5ec2e7", 1))
	equal(t, output, "Hoofbeat: the server answered 401: \ufffd<html> (shown once)\n")
	r.Close()
	output, _ = program("ping", strings.Replace(r.dsn(), "key", "5ec2e7", 1))
	contains(t, output, "can't be reached")
	equal(t, strings.Contains(output, "5ec2e7"), false)
}

var outcomes = []error{nil, errors.New("mine")}

func runJob(t *testing.T, most time.Duration, outcomes ...error) {
	t.Helper()
	for _, want := range outcomes {
		begin := time.Now()
		got := hoofbeat.Beat(context.Background(), "job", hoofbeat.JobOptions{}, func(context.Context) error { return want })
		if got != want {
			t.Errorf("got %v, want %v", got, want)
		}
		if took := time.Since(begin); took > most {
			t.Errorf("it took %s", took)
		}
	}
}

func TestTrouble(t *testing.T) {
	once, twice := []string{"run", "ok", "fail"}, []string{"run", "run", "ok", "ok", "fail", "fail"}
	for _, test := range []struct {
		mode string
		most time.Duration
		want []string
	}{
		{"500", time.Second, twice},
		{"rubbish", time.Second, twice},
		{"401", time.Second, once},
		{"301", time.Second, once},
		{"302", time.Second, once},
		{"303", time.Second, once},
		{"307", time.Second, once},
		{"308", time.Second, once},
		{"hang", 8500 * time.Millisecond, twice},
		{"drip-head", 8500 * time.Millisecond, twice},
		{"drip-body", 8500 * time.Millisecond, once},
	} {
		t.Run(test.mode, func(t *testing.T) {
			tries := len(test.want) / 3
			for i, outcome := range outcomes {
				r := start(t) // Its own, as the end of a run is also tried again later.
				r.set(test.mode)
				runJob(t, test.most, outcome)
				equal(t, r.states(), append(test.want[:tries:tries], test.want[(i+1)*tries:(i+2)*tries]...))
			}
		})
	}
}

func TestWhatFailedTwiceIsSentLater(t *testing.T) {
	r := start(t)
	r.set("500")
	runJob(t, time.Second, outcomes...)
	r.set("202")
	time.Sleep(3 * time.Second)
	states := r.states()
	sort.Strings(states)
	equal(t, states, []string{"fail", "ok"}) // No start comes after its end.
	equal(t, len(r.errors()), 1)
	time.Sleep(2500 * time.Millisecond)
	equal(t, len(r.states()), 2)
}

func TestErrorsLeaveRoomForTheEndsOfRunsLater(t *testing.T) {
	r := start(t)
	r.set("500")
	for i := 0; i < 80; i++ {
		hoofbeat.Capture(errors.New("room"), nil)
	}
	hoofbeat.Flush()
	hoofbeat.Ping("job", hoofbeat.PingOptions{State: "ok"})
	hoofbeat.Flush()
	r.set("202")
	time.Sleep(3 * time.Second)
	equal(t, r.states(), []string{"ok"})
	if got := r.count("room"); got == 0 || got > 50 { // Other tests can hold places for a while.
		t.Errorf("%d errors", got)
	}
}

func TestNoServer(t *testing.T) {
	r := start(t)
	r.Close()
	runJob(t, time.Second, outcomes...)
	for _, dsn := range []string{"nonsense", "ftp://key@example.com/1", "http://example.com/1", "http://[/1"} {
		hoofbeat.Init(hoofbeat.Options{DSN: dsn})
		runJob(t, time.Second, outcomes...)
	}
}

func TestParallel(t *testing.T) {
	r := start(t)
	r.runDelay = 300 * time.Millisecond
	var group sync.WaitGroup
	for i := 0; i < 200; i++ {
		group.Add(1)
		go func() {
			defer group.Done()
			equal(t, hoofbeat.Beat(context.Background(), "job", hoofbeat.JobOptions{}, succeed), nil)
			hoofbeat.Flush()
		}()
	}
	group.Wait()
	seen := map[any]string{}
	for _, sent := range r.bodies {
		seen[sent["run"]] += sent["state"].(string) + " "
	}
	equal(t, len(seen), 200)
	for _, states := range seen {
		equal(t, states, "run ok ")
	}
}

func TestErrorsNeverPileUp(t *testing.T) {
	r := start(t)
	r.set("hang")
	begin := time.Now()
	for i := 0; i < 1000; i++ {
		hoofbeat.Capture(errors.New("pile"), nil)
	}
	if took := time.Since(begin); took > time.Second {
		t.Errorf("Capture waited: %s", took)
	}
	hoofbeat.Flush()
	if took := time.Since(begin); took > 5*time.Second {
		t.Errorf("Flush took %s", took)
	}
	if got := r.count("pile"); got > 200 {
		t.Errorf("%d requests", got)
	}
}

func TestABurstStaysUnderTheLimit(t *testing.T) {
	r := start(t)
	r.set("hang")
	begin := make(chan struct{})
	var group sync.WaitGroup
	for i := 0; i < 2000; i++ {
		group.Add(1)
		go func() {
			defer group.Done()
			<-begin
			hoofbeat.Capture(errors.New("burst"), nil)
		}()
	}
	close(begin)
	group.Wait()
	time.Sleep(time.Second) // Before the second try.
	equal(t, r.count("burst"), 100)
	hoofbeat.Flush()
	r.set("202")
	for i := 0; i < 100; i++ { // Every place is free again.
		hoofbeat.Capture(errors.New("later"), nil)
	}
	hoofbeat.Flush()
	equal(t, r.count("later"), 100) // The others are tried again too.
}

func TestALongMessage(t *testing.T) {
	r := start(t)
	hoofbeat.Ping("job", hoofbeat.PingOptions{State: "fail", Message: strings.Repeat("x", 2_000_000)})
	equal(t, len(r.bodies[0]["message"].(string)), 10_000)
}

func TestANumberThatIsNotOne(t *testing.T) {
	r := start(t)
	for _, value := range []float64{math.NaN(), math.Inf(1), math.Inf(-1)} {
		number := hoofbeat.Number(value)
		hoofbeat.Ping("job", hoofbeat.PingOptions{Count: number, JobOptions: hoofbeat.JobOptions{Grace: number}})
	}
	ping := body{"env": "test", "state": "ok"}
	equal(t, r.bodies, []body{ping, ping, ping})
}

type odd struct{}

func (odd) Error() string { panic("odd") }

func TestOddValues(t *testing.T) {
	r := start(t)
	var none *fs.PathError
	long := errors.New(strings.Repeat("é", 1_000_000))
	for _, err := range []error{nil, odd{}, none, long, errors.Join(long, odd{})} {
		hoofbeat.Capture(err, map[string]any{"a": odd{}, "b": nil, "c": []int{1}, "d": true})
		hoofbeat.Flush()
	}
	sent := r.errors()
	equal(t, len(sent), 4)
	equal(t, sent[0]["c"]+sent[0]["d"], "[1]true")
	contains(t, sent[0]["exception.stacktrace"], "go_test.TestOddValues(...)\n\t")
	hoofbeat.Ping("half \xff", hoofbeat.PingOptions{Count: hoofbeat.Number(0), Message: "\xff"})
	equal(t, r.states(), []string{"ok"})
	equal(t, r.bodies[len(r.bodies)-1]["count"], 0.0)
}
