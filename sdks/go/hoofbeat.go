// Package hoofbeat is Hoofbeat's SDK: Beat watches a job, Capture reports an error.
//
// It must never break the program it watches, so nothing here panics, and every wait has an end.
package hoofbeat

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"strings"
	"sync"
	"time"
	"unicode"
)

const (
	timeout   = 2 * time.Second  // For one try. Every request gets two.
	keep      = 30 * time.Second // What failed twice waits in line so long, and is tried again so often.
	pause     = 2 * time.Second
	maxErrors = 100 // On their way at once. A loop of errors must not start endless goroutines.
	self      = "github.com/lgtmoose/hoofbeat/sdks/go."
)

// Options are the settings for Init. An empty one comes from its environment variable.
type Options struct {
	DSN     string // HOOFBEAT_DSN: https://<key>@<host>/<project>
	Env     string // HOOFBEAT_ENV, or "production"
	Release string // HOOFBEAT_RELEASE
	Service string // HOOFBEAT_SERVICE
}

// JobOptions say when a job should run. An empty one is left as it is on the server.
type JobOptions struct {
	Schedule string   `json:"schedule,omitempty"` // Five cron fields, or "every 5 minutes"
	Timezone string   `json:"timezone,omitempty"` // The schedule's, such as "Europe/Amsterdam"
	Grace    *float64 `json:"grace,omitempty"`    // Seconds a run may start late: Number(60), or Number(0)
	Limit    int      `json:"limit,omitempty"`    // Seconds a run may take
	Failures int      `json:"failures,omitempty"` // Bad results in a row before you hear about it
	Rules    string   `json:"rules,omitempty"`    // What a run's numbers must be: "rows > 0, duration < 600"
}

// Number is for the options where 0 means something else than nothing: Grace and Count.
func Number(value float64) *float64 { return &value }

// PingOptions are the parts of one signal.
type PingOptions struct {
	JobOptions
	State   string             `json:"state"`         // "run", "ok" (when empty), "fail" or "log"
	Run     string             `json:"run,omitempty"` // The same for the start and the end of one run
	Message string             `json:"message,omitempty"`
	Count   *float64           `json:"count,omitempty"` // How much the job did: Number(3), or Number(0)
	Numbers map[string]float64 `json:"-"`               // The same, by name
	// Seconds. When 0, the server takes the time between the start and the end.
	Duration float64 `json:"duration,omitempty"`
}

// numbers are those of one run. The job's goroutines may all set them.
type numbers struct {
	sync.Mutex
	values map[string]float64
}

type numbersKey struct{}

// SetNumber says what the job did, such as how many rows it imported. ctx is the one that Beat gave
// to the job. The numbers are sent when the job succeeds.
func SetNumber(ctx context.Context, name string, value float64) {
	var run *numbers
	if ctx != nil {
		run, _ = ctx.Value(numbersKey{}).(*numbers)
	}
	if run == nil {
		warn("SetNumber needs the context that Beat gives to the job")
		return
	}
	run.Lock()
	defer run.Unlock()
	run.values[name] = value
}

type settings struct{ origin, key, env, release, service string }

var (
	mu      sync.Mutex
	current *settings
	places  = make(chan struct{}, maxErrors) // One for each error on its way.
	sending = map[chan struct{}]bool{}
	late    []*report // What waits for the server to come back, oldest first.
	looking bool      // Somebody looks at those from time to time.
	turn    = &sync.Mutex{}
	warned  sync.Once
	client  = http.Client{
		Timeout: timeout,
		// A new connection each time: hours can pass between a job's start and its end.
		Transport: &http.Transport{Proxy: http.ProxyFromEnvironment, DisableKeepAlives: true},
		// Following one can turn a POST into a GET, which would mean "ok".
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
)

type report struct {
	since time.Time
	try   func() (problem string, again bool)
}

func warn(problem string) {
	warned.Do(func() {
		line := []rune(strings.Map(func(r rune) rune {
			if !unicode.IsPrint(r) {
				return ' '
			}
			return r
		}, problem))
		fmt.Fprintf(os.Stderr, "Hoofbeat: %s (shown once)\n", string(line[:min(len(line), 300)]))
	})
}

// Init is optional: without it, the first call reads the environment variables.
func Init(options Options) {
	s := read(options)
	mu.Lock()
	defer mu.Unlock()
	if current != nil && (current.origin != s.origin || current.key != s.key) {
		late, turn = nil, &sync.Mutex{} // What waits for another server would keep the rest waiting.
	}
	current = s
}

func read(options Options) *settings {
	first := func(values ...string) string {
		for _, value := range values {
			if value = strings.TrimSpace(value); value != "" {
				return value
			}
		}
		return ""
	}
	s := &settings{
		env:     first(options.Env, os.Getenv("HOOFBEAT_ENV"), "production"),
		release: first(options.Release, os.Getenv("HOOFBEAT_RELEASE")),
		service: first(options.Service, os.Getenv("HOOFBEAT_SERVICE")),
	}
	dsn := first(options.DSN, os.Getenv("HOOFBEAT_DSN"))
	at, err := url.Parse(dsn)
	switch {
	case dsn == "":
		warn("HOOFBEAT_DSN is not set, so nothing is sent")
	case err != nil || at.Host == "" || at.User.Username() == "" || (at.Scheme != "https" && at.Scheme != "http"):
		warn("HOOFBEAT_DSN is not a valid address, so nothing is sent")
	default:
		s.origin, s.key = at.Scheme+"://"+at.Host, at.User.Username()
	}
	return s
}

func ready() *settings {
	mu.Lock()
	defer mu.Unlock()
	if current == nil { // Under the lock, so it never replaces what Init set in the meantime.
		current = read(Options{})
	}
	return current
}

// try reports what went wrong, and whether another try can help.
func (s *settings) try(path string, body []byte, id string) (problem string, again bool) {
	request, err := http.NewRequest("POST", s.origin+path, bytes.NewReader(body))
	if err != nil {
		return "a report can't be sent", false
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", "Bearer "+s.key)
	request.Header.Set("User-Agent", "hoofbeat-go")
	request.Header.Set("Idempotency-Key", id) // An answer can get lost. The server then knows the next try.
	response, err := client.Do(request)
	if err != nil {
		var outer *url.Error // It holds the address, and with it the key.
		if errors.As(err, &outer) {
			err = outer.Err
		}
		return "the server can't be reached: " + err.Error(), true
	}
	defer response.Body.Close()
	answer, _ := io.ReadAll(io.LimitReader(response.Body, 10_000)) // The status says enough.
	if response.StatusCode < 300 && !bytes.Contains(answer, []byte(`"warnings"`)) {
		return "", false
	}
	return fmt.Sprintf("the server answered %d: %s", response.StatusCode, answer), response.StatusCode >= 500
}

// send works in the background. The channel closes when it is done, 4 seconds after `after` at most.
// Just before that it calls release. What failed twice waits in line, with everything after it.
func (s *settings) send(path string, body any, after <-chan struct{}, release func()) <-chan struct{} {
	done := make(chan struct{})
	data, _ := json.Marshal(body) // It holds only text and numbers, so this can't fail.
	if s.origin == "" {
		release()
		close(done)
		return done
	}
	mu.Lock()
	sending[done] = true
	mu.Unlock()
	go func() {
		if after != nil {
			<-after
		}
		id := newID()
		this := &report{time.Now(), func() (string, bool) { return s.try(path, data, id) }}
		if isAnyLate() {
			wait(this)
			sendLate()
		} else {
			problem, again := this.try()
			if again {
				problem, again = this.try()
			}
			if problem != "" {
				warn(strings.ReplaceAll(problem, s.key, "<key>"))
			}
			if again {
				this.since = time.Now()
				wait(this)
			}
		}
		mu.Lock()
		delete(sending, done)
		mu.Unlock()
		release()
		close(done)
	}()
	return done
}

func isAnyLate() bool {
	mu.Lock()
	defer mu.Unlock()
	return len(late) > 0
}

// wait puts a report in line, and makes sure that somebody looks at it.
func wait(this *report) {
	mu.Lock()
	defer mu.Unlock()
	if len(late) >= maxErrors {
		return
	}
	late = append(late, this)
	if looking {
		return
	}
	looking = true
	go func() {
		for {
			time.Sleep(pause)
			sendLate()
			mu.Lock()
			looking = len(late) > 0
			isDone := !looking
			mu.Unlock()
			if isDone {
				return
			}
		}
	}()
}

// sendLate sends what waits, oldest first, until one fails again.
func sendLate() {
	mu.Lock()
	mine := turn
	mu.Unlock()
	if !mine.TryLock() {
		return // Somebody else does.
	}
	defer mine.Unlock()
	for stop := time.Now().Add(timeout); time.Now().Before(stop); {
		mu.Lock()
		if len(late) == 0 {
			mu.Unlock()
			return
		}
		first := late[0]
		mu.Unlock()
		if time.Since(first.since) < keep {
			if _, again := first.try(); again {
				return
			}
		}
		mu.Lock()
		if len(late) > 0 && late[0] == first { // Init can have changed it.
			late = late[1:]
		}
		mu.Unlock()
	}
}

// Flush waits until everything so far is sent or waits in line, 8 seconds at most. Call it before
// the program ends.
func Flush() {
	mu.Lock()
	waiting := make([]chan struct{}, 0, len(sending))
	for done := range sending {
		waiting = append(waiting, done)
	}
	mu.Unlock()
	for _, done := range waiting {
		<-done
	}
}

func (s *settings) ping(job string, options PingOptions, after <-chan struct{}) <-chan struct{} {
	if options.State == "" {
		options.State = "ok"
	}
	// The server refuses a very long message, and the signal with it.
	options.Message = options.Message[:min(len(options.Message), 10_000)]
	for _, number := range []**float64{&options.Count, &options.Grace} {
		if *number != nil && (math.IsNaN(**number) || math.IsInf(**number, 0)) {
			*number = nil // JSON has no such numbers.
		}
	}
	numbers := map[string]any{}
	for name, value := range options.Numbers {
		numbers[name] = value
		if math.IsNaN(value) || math.IsInf(value, 0) {
			numbers[name] = fmt.Sprint(value) // As text, the server says that it isn't a number.
		}
	}
	body := struct {
		Env     string         `json:"env"`
		Numbers map[string]any `json:"numbers,omitempty"`
		PingOptions
	}{s.env, numbers, options}
	name := url.PathEscape(strings.ToValidUTF8(job, "?")) // The server refuses other bytes.
	return s.send("/p/"+url.PathEscape(s.key)+"/"+name, body, after, func() {})
}

// Ping sends one signal by hand, for a job that Beat can't wrap. It waits, 4 seconds at most.
func Ping(job string, options PingOptions) {
	<-ready().ping(job, options, nil)
}

// Beat runs work as the job: it reports the start, the end, how long it took and any error. It
// returns work's own error. A panic is reported, and then goes on.
func Beat(ctx context.Context, job string, options JobOptions, work func(context.Context) error) (err error) {
	s, run, begin := ready(), newID(), time.Now()
	// Not awaited: the job starts at once. The end waits for it, so the two arrive in order.
	started := s.ping(job, PingOptions{JobOptions: options, State: "run", Run: run}, nil)
	fail := func(kind, message, stack string) {
		// The server would count the time that an end has to wait for it.
		took := time.Since(begin).Seconds()
		sent := s.ping(job, PingOptions{State: "fail", Run: run, Message: message, Duration: took}, started)
		<-s.capture(kind, message, stack, map[string]any{"hoofbeat.job": job, "hoofbeat.run": run}, func() {})
		<-sent
	}
	returned := false
	defer func() {
		if returned {
			return
		}
		value := recover()
		if value == nil { // As a test's FailNow does.
			fail("runtime.Goexit", "The job ended its goroutine", stack())
			return
		}
		kind, message, causes := describe(value)
		fail(kind, message, stack()+causes)
		panic(value)
	}()
	if ctx == nil { // It is a mistake, but WithValue would panic and the job wouldn't run.
		ctx = context.Background()
	}
	found := &numbers{values: map[string]float64{}}
	err = work(context.WithValue(ctx, numbersKey{}, found))
	returned = true
	if err == nil {
		took := time.Since(begin).Seconds()
		found.Lock() // A goroutine that the job left behind may still set one.
		sent := s.ping(job, PingOptions{State: "ok", Run: run, Numbers: found.values, Duration: took}, started)
		found.Unlock()
		<-sent
		return nil
	}
	// An error doesn't know where it was made, and this place is the same for all of them.
	fail(describe(err))
	return err
}

// Capture reports an error that you handle yourself, with the place that calls Capture. It doesn't
// wait: call Flush before the program ends. A nil error is not reported.
func Capture(err error, attributes map[string]any) {
	if err == nil {
		return
	}
	select {
	case places <- struct{}{}:
	default:
		warn(fmt.Sprintf("more than %d reports are waiting, so an error was dropped", maxErrors))
		return
	}
	kind, message, causes := describe(err)
	ready().capture(kind, message, stack()+causes, attributes, func() { <-places })
}

func (s *settings) capture(kind, message, stack string, attributes map[string]any, release func()) <-chan struct{} {
	pairs := func(values map[string]any) []any {
		list := []any{}
		for key, value := range values {
			if value != nil && value != "" {
				list = append(list, map[string]any{"key": key, "value": map[string]string{"stringValue": fmt.Sprint(value)}})
			}
		}
		return list
	}
	all := map[string]any{}
	for key, value := range attributes {
		all[key] = value
	}
	all["exception.type"], all["exception.message"], all["exception.stacktrace"] = kind, message, stack
	record := map[string]any{
		"timeUnixNano":   fmt.Sprint(time.Now().UnixNano()),
		"severityNumber": 17,
		"severityText":   "ERROR",
		"body":           map[string]string{"stringValue": message},
		"attributes":     pairs(all),
	}
	resource := map[string]any{"attributes": pairs(map[string]any{"service.name": s.service,
		"service.version": s.release, "deployment.environment.name": s.env})}
	scopes := []any{map[string]any{"logRecords": []any{record}}}
	return s.send("/v1/logs", map[string]any{"resourceLogs": []any{
		map[string]any{"resource": resource, "scopeLogs": scopes}}}, nil, release)
}

// describe never fails, though an error's own methods may panic.
func describe(value any) (kind, message, causes string) {
	defer func() { _ = recover() }()
	kind, message = "panic", fmt.Sprint(value)
	message = message[:min(len(message), 10_000)]
	err, _ := value.(error)
	if err != nil {
		kind = fmt.Sprintf("%T", err)
	}
	for depth := 0; err != nil && depth < 5; depth++ {
		// fmt.Errorf and errors.New have types that say nothing, so the first that does counts.
		if strings.HasPrefix(kind, "*fmt.") || strings.HasPrefix(kind, "*errors.") {
			kind = fmt.Sprintf("%T", err)
		}
		if err = errors.Unwrap(err); err != nil {
			cause := fmt.Sprint(err)
			causes += fmt.Sprintf("Caused by: %T: %s\n", err, cause[:min(len(cause), 10_000)])
		}
	}
	return kind, message, causes
}

// stack is where the caller is, as Go prints it, without the frames of this package and of panics.
func stack() string {
	var text strings.Builder
	callers := make([]uintptr, 100)
	frames := runtime.CallersFrames(callers[:runtime.Callers(1, callers)])
	for more := true; more; {
		var frame runtime.Frame
		frame, more = frames.Next()
		if !strings.HasPrefix(frame.Function, self) && !strings.HasPrefix(frame.Function, "runtime.") {
			name := strings.ReplaceAll(frame.Function, "[...]", "") // A generic type's method.
			fmt.Fprintf(&text, "%s(...)\n\t%s:%d\n", name, frame.File, frame.Line)
		}
	}
	return text.String()
}

// newID returns a random UUID.
func newID() string {
	id := make([]byte, 16)
	_, _ = rand.Read(id)
	id[6], id[8] = id[6]&0x0f|0x40, id[8]&0x3f|0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}
