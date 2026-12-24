package hoofbeat_test

// Against the real server of this repository. Needs `node` (24) and `pnpm install`.

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"
	"time"

	hoofbeat "github.com/lgtmoose/hoofbeat/sdks/go"
)

// serve starts the server with an empty folder, and returns its address and DSN.
func serve(t *testing.T) (origin, dsn string) {
	free, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := free.Addr().(*net.TCPAddr).Port
	free.Close()
	server := exec.Command("node", "../../server/src/main.ts")
	server.Env = []string{"PATH=" + os.Getenv("PATH"), fmt.Sprintf("PORT=%d", port),
		"HOOFBEAT_TOKEN=conformance-token", "HOOFBEAT_DATA=" + t.TempDir()}
	server.Stderr = os.Stderr
	output, _ := server.StdoutPipe()
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = server.Process.Signal(syscall.SIGTERM)
		_ = server.Wait()
	})
	for lines := bufio.NewScanner(output); lines.Scan(); {
		if rest, found := strings.CutPrefix(lines.Text(), "HOOFBEAT_DSN="); found {
			return fmt.Sprintf("http://localhost:%d", port), strings.Fields(rest)[0]
		}
	}
	t.Fatal("the server didn't start")
	return
}

// read asks the server until it has as many as `count`: events can be read about a second later.
func read(t *testing.T, address, field string, count int) []body {
	t.Helper()
	for stop := time.Now().Add(20 * time.Second); ; time.Sleep(200 * time.Millisecond) {
		request, _ := http.NewRequest("GET", address, nil)
		request.Header.Set("Authorization", "Bearer conformance-token")
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		found := map[string][]body{}
		err = json.NewDecoder(response.Body).Decode(&found)
		response.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		if len(found[field]) >= count {
			return found[field]
		}
		if time.Now().After(stop) {
			t.Fatalf("only %d of %d arrived: %s", len(found[field]), count, address)
		}
	}
}

func charge(order int) {
	hoofbeat.Capture(fmt.Errorf("order %d is refused", order), body{"order.id": order})
}
func restock(order int) { hoofbeat.Capture(fmt.Errorf("order %d is refused", order), nil) }

type cart struct{ price *int }

func (c *cart) total(context.Context) error { *c.price *= 2; return nil }

func TestConformance(t *testing.T) {
	origin, dsn := serve(t)
	hoofbeat.Init(hoofbeat.Options{DSN: dsn, Env: "ci", Release: "1.2.3", Service: "shop"})
	beat := func(job string, options hoofbeat.JobOptions, work func(context.Context) error) {
		defer func() { _ = recover() }()
		_ = hoofbeat.Beat(context.Background(), job, options, work)
	}
	beat("good", hoofbeat.JobOptions{Schedule: "0 2 * * *", Timezone: "America/New_York", Grace: hoofbeat.Number(0), Limit: 600}, succeed)
	for _, message := range []string{"no disk", "no network"} { // Two errors with the same type.
		beat("bad", hoofbeat.JobOptions{}, func(context.Context) error { return errors.New(message) })
	}
	beat("bad", hoofbeat.JobOptions{}, (&cart{}).total)
	for order := 1; order <= 2; order++ { // The same error twice, with another message.
		charge(order)
		hoofbeat.Flush() // The issue is named after its first error.
	}
	restock(3)
	hoofbeat.Flush()

	jobs := map[any]body{}
	for _, job := range read(t, origin+"/api/v1/jobs", "jobs", 2) {
		jobs[job["name"]] = job
	}
	equal(t, jobs["good"]["env"], "ci")
	equal(t, jobs["good"]["state"].(body)["status"], "ok")
	equal(t, jobs["bad"]["state"].(body)["status"], "failing")
	config := jobs["good"]["config"].(body)
	equal(t, []any{config["schedule"], config["timezone"], config["grace"], config["limit"]},
		[]any{"0 2 * * *", "America/New_York", 0.0, 600.0})

	runs := map[any]string{}
	for _, ping := range read(t, origin+"/api/v1/events?kind=ping", "events", 8) { // The newest first.
		run := ping["data"].(body)["run"]
		runs[run] = fmt.Sprint(ping["type"], " ", ping["level"], " ", runs[run])
	}
	count := map[string]int{}
	for _, states := range runs {
		count[states]++
	}
	equal(t, count, map[string]int{"good run good ok ": 1, "bad run bad fail ": 3})

	for _, event := range read(t, origin+"/api/v1/events?kind=error", "events", 6) {
		equal(t, []any{event["env"], event["release"], event["service"]}, []any{"ci", "1.2.3", "shop"})
		if attributes := event["data"].(body)["attributes"].(body); attributes["hoofbeat.job"] != nil {
			equal(t, runs[attributes["hoofbeat.run"]], "bad run bad fail ")
		}
	}
	issues := map[string]float64{}
	for _, issue := range read(t, origin+"/api/v1/issues", "issues", 5) {
		issues[fmt.Sprint(issue["title"], " at ", issue["place"])] = issue["count"].(float64)
	}
	equal(t, len(issues), 5)
	place := "github.com/lgtmoose/hoofbeat/sdks/go_test."
	for title, times := range map[string]float64{
		"*errors.errorString: no disk at ":    1,
		"*errors.errorString: no network at ": 1,
		"runtime.errorString: runtime error: invalid memory address or nil pointer dereference at " + place + "cart.total in conformance_test.go": 1,
		"*errors.errorString: order 1 is refused at " + place + "charge in conformance_test.go":                                                   2,
		"*errors.errorString: order 3 is refused at " + place + "restock in conformance_test.go":                                                  1,
	} {
		equal(t, fmt.Sprint(title, issues[title]), fmt.Sprint(title, times))
	}
	if t.Failed() {
		t.Log(issues)
	}
}

func TestABrokenRule(t *testing.T) {
	origin, dsn := serve(t)
	hoofbeat.Init(hoofbeat.Options{DSN: dsn})
	_ = hoofbeat.Beat(context.Background(), "import", hoofbeat.JobOptions{Rules: "rows > 0"}, func(ctx context.Context) error {
		hoofbeat.SetNumber(ctx, "rows", 0)
		return nil
	})
	state := read(t, origin+"/api/v1/jobs", "jobs", 1)[0]["state"].(body)
	contains(t, state["reason"].(string), "rows is 0 and must be > 0")
}

func TestAJobNameThatIsNotValidText(t *testing.T) {
	origin, dsn := serve(t)
	hoofbeat.Init(hoofbeat.Options{DSN: dsn})
	hoofbeat.Ping("half \xff", hoofbeat.PingOptions{})
	equal(t, read(t, origin+"/api/v1/jobs", "jobs", 1)[0]["name"], "half ?")
}
