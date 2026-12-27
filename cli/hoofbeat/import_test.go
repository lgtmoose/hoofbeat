package main

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const importKey = "a-key-of-the-other-tool"

var importKeys = []string{
	"CRONITOR_API_KEY=" + importKey, "HEALTHCHECKS_API_KEY=" + importKey,
	"UPTIMEROBOT_API_KEY=" + importKey, "SENTRY_AUTH_TOKEN=" + importKey,
}

// otherTool answers with the JSON for each path and query, and with 404 to anything else.
func otherTool(t *testing.T, answers map[string]string) *server {
	s := newServer(t)
	s.mutex.Lock()
	defer s.mutex.Unlock()
	s.answer = func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			t.Errorf("%s was sent", r.Method)
		}
		user, _, _ := r.BasicAuth()
		if user != importKey && r.Header.Get("X-Api-Key") != importKey && r.Header.Get("Authorization") != "Bearer "+importKey {
			w.WriteHeader(401)
			return
		}
		answer, isThere := answers[r.URL.RequestURI()]
		if !isThere {
			w.WriteHeader(404)
			return
		}
		if link, body, found := strings.Cut(answer, "\n\n"); found {
			w.Header().Set("Link", link)
			answer = body
		}
		_, _ = w.Write([]byte(answer))
	}
	return s
}

// imports compares the whole file. It also checks that sync can read it, and that its comments are what was printed.
func imports(t *testing.T, s *server, want string, args ...string) outcome {
	t.Helper()
	if s != nil {
		args = append(args, "--url", s.URL)
	}
	path := filepath.Join(t.TempDir(), "imported.yaml")
	got := finish(t, hoofbeat(importKeys, append([]string{"import", "-o", path}, args...)...))
	text, _ := os.ReadFile(path)
	equal(t, "code", got.code, 0)
	equal(t, "stdout", got.stdout, "")
	if want != "" {
		equal(t, "file", strings.TrimSpace(string(text)), strings.TrimSpace(want))
	}
	if file := readSyncFile(path); len(file.problems) > 0 {
		t.Errorf("sync can't read it: %v", file.problems)
	}
	for line := range strings.Lines(got.stderr) {
		contains(t, string(text), "# "+line)
	}
	got.stdout = string(text)
	return got
}

// The first two monitors are like the examples in the documentation of the YAML and the assertions.
const cronitorPage1 = `{"page": 1, "page_size": 3, "total_monitor_count": 5, "version": "2025-11-28", "monitors": [
	{"type": "job", "key": "daily-backup", "name": "Daily Database Backup", "schedules": ["0 2 * * *", "at 14:05"], "timezone": "America/New_York",
	 "assertions": ["metric.duration < 30min", "metric.error_count = 0", "metric.queue_depth.mean < 100 over 24 hours"],
	 "notify": ["devops-team"], "platform": "linux cron", "grace_seconds": 300, "failure_tolerance": 1, "schedule_tolerance": 0, "paused": false,
	 "tags": [], "group": null, "badges": {"simple": "https://example.com/badge"}, "brand_new": {"token": "hidden-1"}},
	{"type": "check", "key": "abc123", "name": "API Health Endpoint", "schedules": ["every 30s"], "failure_tolerance": 2, "platform": "http", "paused": false,
	 "request": {"url": "https://api.example.com/health", "method": "HEAD", "timeout_seconds": 60, "headers": {"Authorization": "Bearer hidden-2"}, "cookies": {}, "body": null, "regions": ["us-east-1"], "follow_redirects": true, "verify_ssl": false},
	 "assertions": ["response.code = 200", "response.json status = \"healthy\"", "response.json uptime > 0.99", "response.time < 500ms", "response.header X-App-Version = 1.2.3", "ssl_certificate.expires_in > 30 days"],
	 "notify": ["default"], "tags": ["critical", "api"]},
	{"type": "site", "key": "webapp-rum", "name": "Web Application"}]}`

const cronitorPage2 = `{"page": 2, "page_size": 3, "total_monitor_count": 5, "monitors": [
	{"type": "heartbeat", "key": "queue", "schedules": ["every 30s"], "assertions": ["metric.duration < 1min", "metric.count > 0"], "paused": true},
	{"type": "check", "key": "db", "platform": "tcp", "assertions": "not a list", "schedules": ["every 5 min"], "request": {"url": "db.example.com:5432", "method": "TCP"}}]}`

func TestImportCronitor(t *testing.T) {
	s := otherTool(t, map[string]string{
		"/api/monitors?pageSize=1000&withStatus=false":        cronitorPage1,
		"/api/monitors?page=2&pageSize=1000&withStatus=false": cronitorPage2,
	})
	got := imports(t, s, `
# Made by hoofbeat import cronitor. Read the comments before you use it with hoofbeat sync.
source: imported-from-cronitor
jobs:
  # daily-backup: its title there is Daily Database Backup
  # daily-backup: a further schedule (5 14 * * *) isn't carried over
  # daily-backup: it tolerates 0 missed runs there. Here they count like failures, of which it tolerates 1
  # daily-backup: the assertion (metric.queue_depth.mean < 100 over 24 hours) isn't carried over
  # daily-backup: the setting brand_new isn't carried over
  # daily-backup: the setting notify (devops-team) isn't carried over
  # daily-backup: a number that breaks a rule or a limit alerts at once there. Here it is one of the 2 failures
  # daily-backup: a run that doesn't send a number of its rules is skipped there. Here it has failed, if an earlier one sent it
  - name: daily-backup
    schedule: 0 2 * * *
    timezone: America/New_York
    grace: 300
    failures: 2
    limit: 2100
    rules: error_count = 0
  # queue: it runs every 1 minute here, because every 30 seconds isn't possible
  # queue: a run that doesn't send a number of its rules is skipped there. Here it has failed, if an earlier one sent it
  # queue: it is paused there, so it is only a comment here. Take the # and the space after it away to use it
  # - name: queue
  #   schedule: every 1 minute
  #   rules: duration < 60, count > 0
checks:
  # API Health Endpoint: timeout is 30 here, because 60 isn't possible
  # API Health Endpoint: the assertion (response.json uptime > 0.99) isn't carried over
  # API Health Endpoint: it sends GET instead of HEAD, which gets no page to look at
  # API Health Endpoint: not carried over, because it can be secret: the request's headers (Authorization). Add it with ${NAME}
  # API Health Endpoint: it accepts a bad certificate there, and fails here
  # API Health Endpoint: the setting notify (default) isn't carried over
  # API Health Endpoint: the setting request.regions (us-east-1) isn't carried over
  # API Health Endpoint: the setting tags (critical, api) isn't carried over
  - name: API Health Endpoint
    url: https://api.example.com/health
    schedule: every 30 seconds
    failures: 3
    timeout: 30
    status: 200
    jsonPath: status
    jsonValue: healthy
    jsonIs: equals
    slowest: 0.5
    headerName: X-App-Version
    headerValue: 1.2.3
    headerIs: equals
    certificateDays: 30
  # db: the setting assertions isn't carried over
  - name: db
    url: db.example.com:5432
    kind: tcp
    schedule: every 5 minutes
  # webapp-rum: left out: Hoofbeat has nothing like this site`, "cronitor")
	if strings.Contains(got.stdout+got.stderr, "hidden") {
		t.Error("a secret was written")
	}
}

// The example is that of the documentation.
func TestImportCronitorFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cronitor.yaml")
	write := func(text string) {
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(`
jobs:
  nightly-backup:
    schedule: "0 0 * * *"
    assertions:
      - "metric.duration < 15min"
    notify:
      - default
checks:
  website-homepage:
    schedule: "every 1 min"
    request:
      url: "https://example.com"
      method: "GET"
    assertions:
      - "response.time < 2s"
      - "response.code = 200"
heartbeats:
  service-health:
    schedule: "every 5 min"
`)
	imports(t, nil, `
# Made by hoofbeat import cronitor. Read the comments before you use it with hoofbeat sync.
source: shop
jobs:
  - name: service-health
    schedule: every 5 minutes
  # nightly-backup: it has the time zone of the account there. Add a timezone, or it is UTC
  # nightly-backup: the setting notify (default) isn't carried over
  - name: nightly-backup
    schedule: 0 0 * * *
    grace: 60
    limit: 960
checks:
  - name: website-homepage
    url: https://example.com
    schedule: every 1 minute
    slowest: 2
    status: 200`, "cronitor", "--file", path, "--source", "shop")
	for _, text := range []string{"a: [", "jobs: [1]", "jobs: {a: {b: .inf}}", "jobs: {a: {}}\n---\njobs: {b: {}}", "&a [*a]"} {
		write(text)
		got := finish(t, hoofbeat(nil, "import", "cronitor", "--file", path))
		equal(t, text, got.code, 2)
		equal(t, "stdout", got.stdout, "")
	}
}

// The first two are the example of the documentation.
func TestImportHealthchecks(t *testing.T) {
	s := otherTool(t, map[string]string{"/hc/api/v3/checks/?": `{"checks": [
	{"name": "Filesystem Backup", "slug": "filesystem-backup", "tags": "backup fs", "desc": "Runs incremental backup every hour", "grace": 600, "n_pings": 1,
	 "status": "up", "started": false, "last_ping": "2020-03-24T14:02:03+00:00", "next_ping": "2020-03-24T15:02:03+00:00", "manual_resume": false, "methods": "",
	 "start_kw": "START", "success_kw": "SUCCESS", "failure_kw": "ERROR", "filter_subject": true, "filter_body": false, "filter_http_body": false,
	 "filter_default_fail": false, "badge_url": "https://healthchecks.io/b/2/x.svg", "unique_key": "a6c7b0a8", "timeout": 3600},
	{"name": "Database Backup", "slug": "database-backup", "tags": "production db", "desc": "Runs ~/db-backup.sh", "grace": 1200, "status": "paused",
	 "unique_key": "124f983e", "schedule": "15 5 * * *", "tz": "Europe/Riga"},
	{"name": "", "slug": "", "grace": 60, "schedule": "*-*~1 12:00", "tz": "UTC", "channels": "4ec5a071,746a083e"}]}`})
	s.URL += "/hc/"
	imports(t, s, `
# Made by hoofbeat import healthchecks. Read the comments before you use it with hoofbeat sync.
# A read-only key doesn't show who is alerted, so that is missing in these notes.
source: imported-from-healthchecks
jobs:
  # filesystem-backup: its title there is Filesystem Backup
  # filesystem-backup: its limit is the grace time. Raise it if its runs take longer and don't say there when they start
  # filesystem-backup: the setting desc isn't carried over
  # filesystem-backup: the setting failure_kw (ERROR) isn't carried over
  # filesystem-backup: the setting filter_subject (true) isn't carried over
  # filesystem-backup: the setting start_kw (START) isn't carried over
  # filesystem-backup: the setting success_kw (SUCCESS) isn't carried over
  # filesystem-backup: the setting tags (backup fs) isn't carried over
  - name: filesystem-backup
    schedule: every 1 hour
    grace: 600
    limit: 600
  # database-backup: its title there is Database Backup
  # database-backup: its limit is the grace time. Raise it if its runs take longer and don't say there when they start
  # database-backup: the setting desc isn't carried over
  # database-backup: the setting tags (production db) isn't carried over
  # database-backup: it is paused there, so it is only a comment here. Take the # and the space after it away to use it
  # - name: database-backup
  #   schedule: 15 5 * * *
  #   timezone: Europe/Riga
  #   grace: 1200
  #   limit: 1200
  # unnamed: the schedule (*-*~1 12:00 UTC) isn't carried over
  # unnamed: its limit is the grace time. Raise it if its runs take longer and don't say there when they start
  # unnamed: the setting channels (4ec5a071,746a083e) isn't carried over
  # unnamed: it is called "" there. Whatever pings it must use the new name
  - name: unnamed
    grace: 60
    limit: 60`, "healthchecks")
}

// The documentation has no example of an answer, so these follow the types in its OpenAPI file.
func TestImportUptimeRobot(t *testing.T) {
	s := otherTool(t, map[string]string{
		// The host in the link isn't asked.
		"/v3/monitors?limit=200": `{"nextLink": "https://other.example.com/v3/monitors?cursor=7&limit=200", "data": [
	{"id": 1, "type": "KEYWORD", "friendlyName": "Shop", "status": "UP", "url": "https://user:hidden@shop.example.com/a?key=1", "interval": 300, "timeout": 30,
	 "keywordType": "ALERT_NOT_EXISTS", "keywordCaseType": 1, "keywordValue": "Welcome: #1", "httpMethodType": "HEAD", "authType": "HTTP_BASIC", "httpUsername": "hidden", "httpPassword": "hidden",
	 "customHttpHeaders": {"X-Key": "hidden"}, "postValueData": {"a": "hidden"}, "successHttpResponseCodes": ["2xx", "3xx"], "followRedirections": true, "checkSSLErrors": true,
	 "sslExpirationReminder": true, "domainExpirationReminder": false, "config": {"sslExpirationPeriodDays": [7, 30, 14]}, "tags": [{"id": 5, "name": "prod", "color": "red"}],
	 "assignedAlertContacts": [{"alertContactId": 12, "threshold": 0, "recurrence": 0}], "groupId": 0, "regionalData": {"REGION": ["eu"], "THRESHOLD": {"eu": 1500}},
	 "responseTimeThresholdMode": "manual", "customFields": {"team": "hidden"}, "maintenanceWindows": [{"id": 1, "name": "Sundays"}], "apiKey": "hidden"},
	{"type": "API", "friendlyName": "API", "status": "PAUSED", "url": "http://api.example.com/", "interval": 15, "successHttpResponseCodes": ["204"], "followRedirections": false,
	 "config": {"apiAssertions": {"logic": "AND", "checks": [{"property": "$.data.status", "comparison": "equals", "target": "active"}, {"property": "$.data.count", "comparison": "greater_than", "target": 0}]}}}]}`,
		"/v3/monitors?cursor=7&limit=200": `{"nextLink": null, "data": [
	{"type": "PORT", "friendlyName": "Mail", "status": "DOWN", "url": "mail.example.com", "port": 25, "interval": 60},
	{"type": "DNS", "friendlyName": "Names", "url": "example.com", "interval": 3600, "config": {"dnsRecords": {"A": ["192.0.2.1", "192.0.2.2"], "SRV": ["x"]}}},
	{"type": "HEARTBEAT", "friendlyName": "Cron", "interval": 86400, "gracePeriod": 300, "heartbeatUrl": "https://heartbeat.example.com/hidden", "timeout": 30},
	{"type": "KEYWORD", "friendlyName": "Errors", "url": "https://example.com", "interval": 60, "keywordType": "ALERT_EXISTS", "keywordValue": "Error"},
	{"type": "PING", "friendlyName": "Router", "url": "192.0.2.1", "interval": 60}]}`,
	})
	got := imports(t, s, `
# Made by hoofbeat import uptimerobot. Read the comments before you use it with hoofbeat sync.
source: imported-from-uptimerobot
jobs:
  - name: Cron
    grace: 300
    schedule: every 1 day
checks:
  # Shop: not carried over, because it can be secret: the user name and password in its address. Add it with ${NAME}
  # Shop: its address has a ?. If a secret follows, put ${NAME} there instead
  # Shop: the page must contain the keyword with the same capital letters here
  # Shop: it sends GET instead of HEAD, which gets no page to look at
  # Shop: not carried over, because it can be secret: the request's body (a). Add it with ${NAME}
  # Shop: not carried over, because it can be secret: the request's headers (X-Key). Add it with ${NAME}
  # Shop: not carried over, because it can be secret: the sign-in. Add it with ${NAME}
  # Shop: the setting assignedAlertContacts (12) isn't carried over
  # Shop: the setting config.sslExpirationPeriodDays (7, 30, 14) isn't carried over
  # Shop: the setting customFields isn't carried over
  # Shop: the setting maintenanceWindows (Sundays) isn't carried over
  # Shop: the setting regionalData.REGION (eu) isn't carried over
  # Shop: the setting tags (prod) isn't carried over
  - name: Shop
    url: https://shop.example.com/a?key=1
    contains: 'Welcome: #1'
    slowest: 1.5
    certificateDays: 30
    domainDays: 0
    schedule: every 5 minutes
    timeout: 30
  # API: the assertion ($.data.count greater_than 0) isn't carried over
  # API: it doesn't follow redirects there, and does here
  # API: it runs every 30 seconds here, because every 15 seconds isn't possible
  # API: it is paused there, so it is only a comment here. Take the # and the space after it away to use it
  # - name: API
  #   url: http://api.example.com/
  #   jsonPath: data.status
  #   jsonValue: active
  #   jsonIs: equals
  #   status: 204
  #   schedule: every 30 seconds
  - name: Mail
    url: mail.example.com:25
    kind: tcp
    schedule: every 1 minute
  # Names: the A record (192.0.2.2) isn't carried over
  # Names: the SRV record (x) isn't carried over
  - name: Names
    url: example.com
    kind: dns
    record: A
    recordValue: 192.0.2.1
    schedule: every 1 hour
  # Errors: the keyword (Error, ALERT_EXISTS) isn't carried over
  - name: Errors
    url: https://example.com
    schedule: every 1 minute
  # Router: left out: Hoofbeat has nothing like the type PING`, "uptimerobot")
	if strings.Contains(got.stdout+got.stderr, "hidden") {
		t.Error("a secret was written")
	}
}

const sentryCrons = `[{"id": "1", "name": "Nightly import", "slug": "nightly-import", "status": "active", "isMuted": false, "isUpserting": true, "dateCreated": "2026-01-01T00:00:00Z",
	"config": {"schedule_type": "crontab", "schedule": "@daily", "checkin_margin": 5, "max_runtime": 30, "timezone": "Europe/Vienna", "failure_issue_threshold": 2, "recovery_threshold": 3, "alert_rule_id": null},
	"environments": [{"name": "production", "status": "ok", "isMuted": false}, {"name": "Staging", "status": "error", "isMuted": true}],
	"project": {"id": "2", "slug": "shop", "name": "shop"}, "owner": {"type": "team", "id": "3", "name": "ops"}}]`

// The uptime monitor is that of the documentation's example.
const sentryUptime = `[{"id": "123", "name": "Error Monitor", "type": "error", "enabled": true},
	{"id": "234567891", "projectId": "1", "name": "[us] Example", "description": null, "type": "uptime_domain_failure", "workflowIds": [], "owner": {"type": "team", "id": "1234", "name": "abc"},
	"dataSources": [{"id": "271218", "type": "uptime_subscription", "queryObj": {"url": "https://example.com", "method": "POST", "body": "{\"level\": \"hidden\"}",
	"headers": [["content-type", "application/json"], ["user-agent", "hidden"]], "intervalSeconds": 60, "timeoutMs": 5000, "traceSampling": false, "responseCaptureEnabled": true, "assertion": null}}],
	"config": {"mode": 1, "environment": "us", "downtimeThreshold": 3, "recoveryThreshold": 1}, "enabled": true, "latestGroup": null}]`

func TestImportSentry(t *testing.T) {
	crons, uptime := "/api/0/organizations/acme/monitors/?project=-1", "/api/0/organizations/acme/detectors/?per_page=100&project=-1&type=uptime_domain_failure"
	link := `<https://other.example.com/?cursor=0:0:1>; rel="previous"; results="false"; cursor="0:0:1", <https://other.example.com/?cursor=0:100:0>; rel="next"; results="%t"; cursor="0:100:0"`
	answers := map[string]string{
		crons: fmt.Sprintf(link, true) + "\n\n" + sentryCrons,
		"/api/0/organizations/acme/monitors/?cursor=0%3A100%3A0&project=-1": fmt.Sprintf(link, false) + "\n\n" + strings.NewReplacer("nightly-import", "yearly", `"@daily"`, `[2, "month"]`).Replace(sentryCrons),
		uptime: sentryUptime,
	}
	s := otherTool(t, answers)
	got := imports(t, s, `
# Made by hoofbeat import sentry. Read the comments before you use it with hoofbeat sync.
source: imported-from-sentry
jobs:
  # nightly-import: its title there is Nightly import
  # nightly-import: it is muted in the environment Staging there
  # nightly-import: its code sends its settings with each run. They replace those of the file, so change them there
  # nightly-import: the setting owner (ops) isn't carried over
  # nightly-import: the setting project (shop) isn't carried over
  - name: nightly-import
    schedule: 0 0 * * *
    timezone: Europe/Vienna
    grace: 300
    limit: 1800
    failures: 2
    recoveries: 3
  - name: nightly-import
    env: Staging
    schedule: 0 0 * * *
    timezone: Europe/Vienna
    grace: 300
    limit: 1800
    failures: 2
    recoveries: 3
  # yearly: its title there is Nightly import
  # yearly: a month is 30 days here
  # yearly: it is muted in the environment Staging there
  # yearly: its code sends its settings with each run. They replace those of the file, so change them there
  # yearly: the setting owner (ops) isn't carried over
  # yearly: the setting project (shop) isn't carried over
  - name: yearly
    schedule: every 60 days
    grace: 300
    limit: 1800
    failures: 2
    recoveries: 3
  - name: yearly
    env: Staging
    schedule: every 60 days
    grace: 300
    limit: 1800
    failures: 2
    recoveries: 3
checks:
  # [us] Example: not carried over, because it can be secret: the request's body. Add it with ${NAME}
  # [us] Example: not carried over, because it can be secret: the request's headers (content-type, user-agent). Add it with ${NAME}
  # [us] Example: the setting owner (abc) isn't carried over
  # [us] Example: the setting projectId (1) isn't carried over
  - name: '[us] Example'
    env: us
    url: https://example.com
    schedule: every 1 minute
    timeout: 5
    failures: 3
    recoveries: 1
    method: POST`, "sentry", "--org", "acme")
	if strings.Contains(got.stdout+got.stderr, "hidden") {
		t.Error("a secret was written")
	}

	delete(answers, uptime)
	got = imports(t, otherTool(t, answers), "", "sentry", "--org", "acme")
	contains(t, got.stderr, "This Sentry has no list of uptime monitors")
}

func hostile() string {
	name := `x\n- name: evil\n  # \u001b[31m\u202e\u2028\u0085 ${HOOFBEAT_TOKEN}`
	return `{"data": [
	{"type": "HTTP", "friendlyName": "` + name + `", "url": "https://example.com/?a=${HOOFBEAT_TOKEN}&b=` + importKey + `", "tags": [{"name": "` + name + `"}], "` + name + `": 1},
	{"type": "HTTP", "friendlyName": "` + name + `", "url": "https://example.com/"},
	{"type": "KEYWORD", "friendlyName": "2026-01-31", "url": "https://example.com/", "keywordType": "ALERT_NOT_EXISTS", "keywordValue": "${HOOFBEAT_TOKEN}"},
	{"type": "KEYWORD", "friendlyName": "*a", "url": "https://example.com/", "keywordType": "ALERT_NOT_EXISTS", "keywordValue": "<<"},
	{"type": "HTTP", "friendlyName": "012", "url": "javascript:alert(1)"},
	{"type": "HTTP", "friendlyName": 7, "url": ["https://example.com/"]},
	{"type": "HTTP", "friendlyName": "` + strings.Repeat("😀", 300) + `", "url": "https://example.com/", "interval": 1e300, "timeout": -1}]}`
}

func TestImportHostileText(t *testing.T) {
	s := otherTool(t, map[string]string{"/v3/monitors?limit=200": hostile()})
	got := imports(t, s, "", "uptimerobot")
	path := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(path, []byte(got.stdout), 0o600); err != nil {
		t.Fatal(err)
	}
	file := readSyncFile(path)
	var names []string
	for _, one := range file.entries {
		names = append(names, fmt.Sprint(one.fields["name"]))
	}
	first := "x - name: evil # ?[31m??? $(HOOFBEAT_TOKEN}"
	equal(t, "names", strings.Join(names, "|"), strings.Join([]string{first, first + "-2", "2026-01-31", "*a", strings.Repeat("😀", 95)}, "|"))
	equal(t, "url", fmt.Sprint(file.entries[0].fields["url"]), "https://example.com/?a=$%7BHOOFBEAT_TOKEN}&b=<key>")
	equal(t, "contains", file.entries[2].fields["contains"], nil)
	equal(t, "contains", file.entries[3].fields["contains"], any("<<"))
	equal(t, "secrets", len(file.secrets), 0)
	if text := got.stdout + got.stderr; printable(text) != text || strings.Contains(text, importKey) {
		t.Errorf("control characters or the key: %q", text)
	}
}

func TestImportFails(t *testing.T) {
	s := otherTool(t, map[string]string{
		"/empty/api/v3/checks/?": `{"checks": []}`,
		"/html/api/v3/checks/?":  "<html>",
		"/list/api/v3/checks/?":  `{"checks": [1]}`,
		"/other/api/v3/checks/?": `{"error": "no"}`,
		"/large/api/v3/checks/?": strings.Repeat(" ", maxAnswer+1),
		"/there/api/v3/checks/?": `{"checks": [{"slug": "a"}]}`,
	})
	s.mutex.Lock()
	plain := s.answer
	s.answer = func(w http.ResponseWriter, r *http.Request) {
		if path, isMoved := strings.CutPrefix(r.URL.Path, "/moved"); isMoved {
			http.Redirect(w, r, "/there"+path, 302)
		} else if strings.HasPrefix(r.URL.Path, "/endless") {
			_, _ = fmt.Fprintf(w, `{"data": [{"type": "PING"}], "nextLink": "?cursor=1"}`)
		} else if r.URL.Path == "/short/api/monitors" {
			_, _ = fmt.Fprint(w, `{"monitors": [], "total_monitor_count": 3}`)
		} else if r.URL.Path == "/uncounted/api/monitors" {
			page := map[string]string{"": `{"key": "one", "type": "job"}`, "2": `{"key": "two", "type": "job"}`}[r.URL.Query().Get("page")]
			_, _ = fmt.Fprintf(w, `{"monitors": [%s], "total_monitor_count": "2"}`, page)
		} else if strings.HasPrefix(r.URL.Path, "/busy") {
			w.WriteHeader(429)
		} else {
			plain(w, r)
		}
	}
	s.mutex.Unlock()

	there := filepath.Join(t.TempDir(), "there")
	if err := os.WriteFile(there, []byte("mine"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, one := range []struct {
		says, key string
		args      []string
	}{
		{"refused the key in HEALTHCHECKS_API_KEY (401)", "a-wrong-key", []string{"healthchecks", "--url", s.URL}},
		{"HEALTHCHECKS_API_KEY is not set", "", []string{"healthchecks", "--url", s.URL}},
		{"there are no monitors", importKey, []string{"healthchecks", "--url", s.URL + "/empty"}},
		{"isn't JSON", importKey, []string{"healthchecks", "--url", s.URL + "/html"}},
		{"isn't a list of monitors", importKey, []string{"healthchecks", "--url", s.URL + "/list"}},
		{"isn't a list of monitors", importKey, []string{"healthchecks", "--url", s.URL + "/other"}},
		{"larger than 20 MB", importKey, []string{"healthchecks", "--url", s.URL + "/large"}},
		{"(404)", importKey, []string{"healthchecks", "--url", s.URL + "/nowhere"}},
		{"(429)", importKey, []string{"healthchecks", "--url", s.URL + "/busy"}},
		{"302, a redirect", importKey, []string{"healthchecks", "--url", s.URL + "/moved"}},
		{"has no end after 100", importKey, []string{"uptimerobot", "--url", s.URL + "/endless"}},
		{"has no end after 0", importKey, []string{"cronitor", "--url", s.URL + "/short"}},
		{"must start with https://", importKey, []string{"healthchecks", "--url", "http://checks.example.com"}},
		{"must be an address", importKey, []string{"healthchecks", "--url", "https://" + importKey + "@checks.example.com"}},
		{"is there already", importKey, []string{"healthchecks", "--url", s.URL + "/there", "-o", there}},
		{"See: hoofbeat help", importKey, []string{"nagios"}},
		{"See: hoofbeat help", importKey, []string{"sentry"}},
		{"See: hoofbeat help", importKey, []string{"healthchecks", "--org", "acme"}},
		{"See: hoofbeat help", importKey, []string{"healthchecks", "--file", there}},
	} {
		settings := []string{"HEALTHCHECKS_API_KEY=" + one.key, "UPTIMEROBOT_API_KEY=" + one.key, "CRONITOR_API_KEY=" + one.key}
		got := finish(t, hoofbeat(settings, append([]string{"import"}, one.args...)...))
		equal(t, one.says, got.code, 2)
		equal(t, "stdout", got.stdout, "")
		contains(t, got.stderr, one.says)
		if one.key != "" && strings.Contains(got.stderr, one.key) {
			t.Errorf("the key was printed: %s", got.stderr)
		}
	}
	text, _ := os.ReadFile(there)
	equal(t, "file", string(text), "mine")

	got := finish(t, hoofbeat(importKeys, "import", "cronitor", "--url", s.URL+"/uncounted"))
	contains(t, got.stdout, "- name: two\n")
}

// A real server accepts what was imported, also what was paused.
func TestImportThenSync(t *testing.T) {
	real := startServer(t)
	page := cronitorPage1[:strings.LastIndex(cronitorPage1, "]}")] + "," + cronitorPage2[strings.Index(cronitorPage2, "[")+1:]
	other := otherTool(t, map[string]string{
		"/api/monitors?pageSize=1000&withStatus=false":                                            page,
		"/v3/monitors?limit=200":                                                                  hostile(),
		"/api/0/organizations/acme/monitors/?project=-1":                                          sentryCrons,
		"/api/0/organizations/acme/detectors/?per_page=100&project=-1&type=uptime_domain_failure": sentryUptime,
	})
	for _, one := range []struct {
		count int
		args  []string
	}{{4, []string{"cronitor"}}, {3, []string{"sentry", "--org", "acme"}}, {5, []string{"uptimerobot"}}} {
		text := imports(t, other, "", one.args...).stdout
		real.write(strings.ReplaceAll(strings.ReplaceAll(text, "  # - ", "  - "), "  #   ", "    "))
		got := finish(t, hoofbeat(real.settings, "sync", "--file", real.file))
		equal(t, "sync says "+got.stderr, got.code, 0)
		contains(t, got.stdout, fmt.Sprintf("%d changed.", one.count))
		got = finish(t, hoofbeat(real.settings, "sync", "--check", "--file", real.file))
		equal(t, "nothing differs afterwards: "+got.stdout, got.code, 0)
	}
	real.write("source: capitals\njobs:\n  - name: twice\n    schedule: every 1 day\n  - name: twice\n    env: Production\n    schedule: every 1 day\n")
	for _, one := range [][]string{{"sync"}, {"sync", "--check"}} {
		got := finish(t, hoofbeat(real.settings, append(one, "--file", real.file)...))
		equal(t, "two that differ in a capital letter: "+got.stdout+got.stderr, got.code, 0)
	}
	backup := real.jobs()["daily-backup"].Config
	equal(t, "config", fmt.Sprintf("%v %v %v %v", backup["grace"], backup["limit"], backup["failures"], backup["rules"]), "300 2100 2 error_count = 0")
}

func TestImportDoubts(t *testing.T) {
	made := func(from func(map[string]any) *monitor, all ...string) string {
		t.Helper()
		var monitors []*monitor
		for _, text := range all {
			one, err := decodeJSON([]byte(text))
			if err != nil {
				t.Fatal(err)
			}
			monitors = append(monitors, from(one.(map[string]any)))
		}
		file, _ := settingsFile("x", "x", nil, monitors)
		return file
	}
	// Cron wants both of these days, and Hoofbeat either.
	contains(t, made(fromCronitor, `{"type": "job", "key": "a", "schedule": "0 9 */2 * 1"}`), "the schedule (0 9 */2 * 1) isn't carried over")
	contains(t, made(fromCronitor, `{"type": "job", "key": "a", "schedule": "0 9 1 * 1"}`), "schedule: 0 9 1 * 1")

	page := `{"type": "check", "key": "a", "request": {"url": "https://example.com"}, "assertions": [%q]}`
	contains(t, made(fromCronitor, fmt.Sprintf(page, `response.body contains "\"ok\": 1"`)), `contains: '"ok": 1'`)
	contains(t, made(fromCronitor, fmt.Sprintf(page, `response.body contains say "ok"`)), `contains: say "ok"`)
	contains(t, made(fromCronitor, fmt.Sprintf(page, `response.body contains "a":"b"`)), `the assertion (response.body contains "a":"b") isn't carried over`)

	// Whatever pings a job keeps its name.
	names := made(fromCronitor, `{"type": "check", "name": "queue", "request": {"url": "https://example.com"}}`,
		`{"type": "job", "key": "queue"}`, `{"type": "job", "key": "queue"}`, `{"type": "job", "key": "queue-2"}`)
	for _, part := range []string{"jobs:\n  - name: queue\n", `queue-4: it is called "queue" there`, "  - name: queue-2\n", "  - name: queue-3\n    url: https://example.com"} {
		contains(t, names, part)
	}

	if text := made(fromUptimeRobot, `{"type": "HEARTBEAT", "friendlyName": "a", "interval": 300, "gracePeriod": null}`); strings.Contains(text, "grace") {
		t.Error(text)
	}
	for _, port := range []string{"null", "0", "70000"} {
		contains(t, made(fromUptimeRobot, `{"type": "PORT", "friendlyName": "a", "url": "example.com", "port": `+port+`}`), "left out: its address isn't a host and a port")
	}
	value := `{"type": "API", "friendlyName": "a", "url": "https://example.com", "config": {"apiAssertions": {"logic": "AND", "checks": [{"property": "$.error", "comparison": "equals"%s}]}}}`
	contains(t, made(fromUptimeRobot, fmt.Sprintf(value, `, "target": null`)), `jsonValue: "null"`)
	contains(t, made(fromUptimeRobot, `{"type": "PORT", "friendlyName": "a", "url": "2001:db8::1", "port": 25}`), "url: '[2001:db8::1]:25'")
	twice := made(fromSentryCron, `{"slug": "a", "environments": [{"name": "Production", "status": "disabled"}, {"name": "production", "status": "ok"}]}`)
	contains(t, twice, "\n  - name: a\n")
	contains(t, twice, "\n  # - name: a\n  #   env: Production\n")
	contains(t, made(fromSentryCron, `{"slug": "a", "status": "disabled"}`, `{"slug": "a"}`), "\n  - name: a\n")
	none := made(fromSentryCron, `{"slug": "a", "config": {"checkin_margin": null, "max_runtime": null}}`)
	contains(t, none, "its grace time is 5 minutes here")
	contains(t, none, "24 hours here")
	contains(t, made(fromSentryCron, `{"slug": "a", "config": {"checkin_margin": 0}}`), "    grace: 0\n")
	was := made(fromUptimeRobot, `{"type": "HTTP", "friendlyName": "a", "url": "https://example.com", "keywordValue": "hi", "keywordType": "ALERT_NOT_EXISTS"}`)
	equal(t, "a keyword from when it had another type", strings.Contains(was, "contains"), false)

	for text, want := range map[string]string{
		`"responseTimeThreshold": 2000, "responseTimeThresholdMode": "manual", "regionalData": {"REGION": ["eu"]}`: "slowest: 2\n",
		`"responseTimeThreshold": 2000, "regionalData": {"THRESHOLD": {"eu": 1500}}`:                               "slowest: 1.5\n",
		`"regionalData": {"THRESHOLD": 1500}`:                                                                      "regionalData.THRESHOLD isn't carried over",
		`"config": {"apiAssertions": "status 200"}`:                                                                "config.apiAssertions isn't carried over",
	} {
		contains(t, made(fromUptimeRobot, `{"type": "API", "friendlyName": "a", "url": "https://example.com", `+text+`}`), want)
	}
	contains(t, made(fromUptimeRobot, `{"type": "HTTP", "friendlyName": "a", "url": "http://example.com", "domainExpirationReminder": true}`), "the reminder about its domain")
	check := made(fromCronitor, `{"type": "check", "key": "a", "grace_seconds": 300, "schedule_tolerance": 2, "request": {"url": "https://example.com"}}`)
	contains(t, check, "schedule_tolerance (2) isn't carried over")
	contains(t, check, "grace_seconds (300) isn't carried over")
	contains(t, made(fromSentryCron, `{"slug": "a", "config": {"schedule": {"value": "0 2 * * *"}}}`), "the schedule (")

	records := `{"type": "DNS", "friendlyName": "a", "url": "example.com", "config": {"dnsRecords": {%s}}}`
	contains(t, made(fromUptimeRobot, fmt.Sprintf(records, `"SRV": ["x"]`)), "left out: Hoofbeat can't look up any of its records")
	long := made(fromUptimeRobot, fmt.Sprintf(records, `"TXT": ["`+strings.Repeat("x", 1001)+`"]`))
	contains(t, long, "record: TXT")
	contains(t, long, "isn't carried over")

	environments := `{"slug": "a", "environments": [{"name": "production"}, {"name": "off", "status": "disabled"}, {"name": "gone", "status": "pending_deletion"}]}`
	off := made(fromSentryCron, environments)
	contains(t, off, "  - name: a\n  # - name: a\n  #   env: \"off\"\n")
	if strings.Contains(off, "gone\n") {
		t.Error(off)
	}
	contains(t, made(fromCronitor, `{"type": "job", "key": "a", "assertions": ["metric.error_rate < 0.05"]}`), "the assertion (metric.error_rate < 0.05) isn't carried over")

	contains(t, made(fromUptimeRobot, fmt.Sprintf(value, `, "target": 1.50`)), `jsonValue: "1.5"`)
	for property, want := range map[string]string{"status_code": "    status: 201\n", "body": "the assertion (body equals 201) isn't", "headers.x": "the assertion (headers.x equals 201) isn't"} {
		text := strings.Replace(fmt.Sprintf(value, `, "target": 201`), "$.error", property, 1)
		contains(t, made(fromUptimeRobot, text), want)
	}
	for text, want := range map[string]string{
		`"url": "example.com", "port": 1, "portAlertCondition": "OPEN"`:   "left out: it alerts when the port is open",
		`"url": "example.com", "port": 1, "portAlertCondition": "CLOSED"`: "url: example.com:1\n",
		`"url": "example.com/a", "port": 443`:                             "left out",
		`"url": "tcp://example.com:25/", "port": 25`:                      "url: example.com:25\n",
		`"url": "example.com:25", "port": 25`:                             "url: example.com:25\n",
	} {
		contains(t, made(fromUptimeRobot, `{"type": "PORT", "friendlyName": "a", `+text+`}`), want)
	}
	contains(t, made(fromCronitor, fmt.Sprintf(page, `response.json a.b = 1.0`)), `jsonValue: "1"`)
	contains(t, made(fromCronitor, fmt.Sprintf(page, `response.json a.b contains 2.0`)), `jsonValue: "2.0"`)
	contains(t, made(fromCronitor, `{"type": "job", "key": "a", "failure_tolerance": 2, "assertions": ["metric.duration < 90"]}`), "or a limit alerts at once there")
	contains(t, made(fromCronitor, `{"type": "job", "key": "a", "assertions": ["metric.duration < 90"]}`), "    limit: 150\n")
	contains(t, made(fromCronitor, fmt.Sprintf(page, `response.json a.b = []`)), "isn't carried over")
	contains(t, made(fromCronitor, `{"type": "job", "key": "a", "assertions": ["metric.queue.mean < 100"]}`), "(metric.queue.mean < 100) isn't carried over")
	contains(t, made(fromCronitor, fmt.Sprintf(page, `response.json a.b = 007`)), `jsonValue: "007"`)
	contains(t, made(fromCronitor, fmt.Sprintf(page, `response.body contains 'ok'`)), "isn't carried over")
	contains(t, made(fromCronitor, `{"type": "job", "key": "a", "failure_tolerance": 2, "assertions": ["metric.errors = 0"]}`), "alerts at once there. Here it is one of the 3 failures")
	contains(t, made(fromUptimeRobot, fmt.Sprintf(value, "")), "the assertion ($.error equals")
	contains(t, made(fromUptimeRobot, fmt.Sprintf(value, `, "target": {"a": 1}`)), "the assertion ($.error equals")
}

func TestImportCron(t *testing.T) {
	for given, want := range map[string]string{
		"0/15 * * * *": "0-59/15 * * * *", "5/20 1/4 1/2 1/3 1-6/2": "5-59/20 1-23/4 1-31/2 1-12/3 1-6/2",
		"0 9 ? * MON-FRI": "0 9 * * MON-FRI", "*/5,59 0-6,22 L jan,DEC *": "*/5,59 0-6,22 L jan,DEC *", "0 0 * * 5#2": "0 0 * * 5#2", "0 0 * * 7": "0 0 * * 7", "0 0 29 2 *": "0 0 29 2 *", "0 0 31 4-6 *": "0 0 31 4-6 *", "0 0 31 2 1": "0 0 31 2 1", "0 0 ? 2 *": "0 0 * 2 *",
	} {
		equal(t, given, cronOf(given), want)
	}
	for _, bad := range []string{"0 0 * * L5", "*/90 * * * *", "60 * * * *", "0 22-2 * * *", "0 0 0 * *", "0 0 1W * *", "0 0 * * MON/2", "0 ? * * *", "* * * *", "0 0 * * *#2", "a b c d e", "1,,2 * * * *", "*/0 * * * *", "0 0 L/2 * *", "0 0 * * 7/2", "0 0 * * 1/2", "0 0 31 2 *", "0 0 31 2 ?", "0 0 30 FEB *", "0 0 31 4-6/2 *", "*-5 * * * *"} {
		equal(t, bad, cronOf(bad), "")
	}
}
