package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"go.yaml.in/yaml/v3"
)

// cronOf writes a schedule as Hoofbeat reads it, or gives nothing if it can't be written so.
func cronOf(schedule string) string {
	limits := [5][2]int{{0, 59}, {0, 23}, {1, 31}, {1, 12}, {0, 7}}
	names := [5]string{3: "   janfebmaraprmayjunjulaugsepoctnovdec", 4: "sunmontuewedthufrisat"}
	fields := strings.Fields(schedule)
	if len(fields) != 5 {
		return ""
	}
	earliest, longest := 31, 0
	for i, field := range fields {
		first, last := limits[i][0], limits[i][1]
		number := func(text string) (int, bool) {
			if at := strings.Index(names[i], strings.ToLower(text)); len(text) == 3 && at >= 0 && at%3 == 0 {
				return at / 3, true
			}
			found, err := strconv.ParseUint(text, 10, 8)
			return int(found), err == nil && int(found) >= first && int(found) <= last
		}
		parts := strings.Split(field, ",")
		for j, part := range parts {
			if i == 2 && part == "L" || part == "*" {
				if i == 3 {
					longest = 31
				} else if i == 2 {
					earliest = 1
				}
				continue
			}
			if part == "?" && (i == 2 || i == 4) && len(parts) == 1 {
				parts[j] = "*"
				if i == 2 {
					earliest = 1
				}
				continue
			}
			span, step, hasStep := strings.Cut(part, "/")
			day, week, hasWeek := strings.Cut(span, "#")
			from, to, isRange := strings.Cut(day, "-")
			start, isStart := number(from)
			end, isEnd := number(to)
			count, err := strconv.ParseUint(step, 10, 8)
			if from != "*" && !isStart || isRange && (!isEnd || start > end) ||
				hasStep && (err != nil || count == 0 || int(count) > last) ||
				isRange && from == "*" || hasWeek && (i != 4 || from == "*" || isRange || hasStep || len(week) != 1 || week < "1" || week > "5") {
				return ""
			}
			if hasStep && from != "*" && !isRange { // 5/20 goes on to the end.
				// The tools don't agree on whether 1/2 has the Sunday at the end of the week.
				if from != strconv.Itoa(start) || i == 4 {
					return ""
				}
				end = last
				parts[j] = fmt.Sprintf("%d-%d/%d", start, end, count)
			}
			if from == "*" {
				start, end = first, last
			}
			if i == 2 {
				earliest = min(earliest, start)
			}
			for month := start; i == 3 && month <= max(start, end); month += max(1, int(count)) {
				longest = max(longest, [13]int{0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31}[month])
			}
		}
		fields[i] = strings.Join(parts, ",")
	}
	if fields[4] == "*" && earliest > longest { // Such as 31 February, which some use for never.
		return ""
	}
	return strings.Join(fields, " ")
}

// tool is another monitoring service that import can read.
type tool struct {
	keyName, origin string
	sign            func(request *http.Request, key string)
	read            func(*remote) ([]*monitor, error)
}

func bearer(request *http.Request, key string) { request.Header.Set("Authorization", "Bearer "+key) }

var tools = map[string]tool{
	"cronitor": {"CRONITOR_API_KEY", "https://monitor.io", func(request *http.Request, key string) {
		request.SetBasicAuth(key, "")
		request.Header.Set("Cronitor-Version", "2025-11-28")
	}, readCronitor},
	"healthchecks": {"HEALTHCHECKS_API_KEY", "https://healthchecks.io", func(request *http.Request, key string) {
		request.Header.Set("X-Api-Key", key)
	}, readHealthchecks},
	"uptimerobot": {"UPTIMEROBOT_API_KEY", "https://api.uptimerobot.com", bearer, readUptimeRobot},
	"sentry":      {"SENTRY_AUTH_TOKEN", "https://sentry.io", bearer, readSentry},
}

var (
	jsonPath  = regexp.MustCompile(`^[\w-]+(\[\d+\])*(\.[\w-]+(\[\d+\])*)*$`)
	timeSpan  = regexp.MustCompile(`^(\d+(?:\.\d+)?|)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|weeks?)$`)
	timeOfDay = regexp.MustCompile(`^at (\d\d?):(\d\d)$`)
	assertion = regexp.MustCompile(`^(\S+)(?:\s+(.+?))??\s+(!contains|contains|!=|<=|>=|=|<|>)\s+(.+)$`)
	// Of several runs, which nothing sends.
	aggregate  = regexp.MustCompile(`^metric\..+\.(mean|avg|min|max|sum|count|p\d+)$`)
	metric     = regexp.MustCompile(`^metric\.([\p{L}\p{N}_.-]{1,50})$`)
	nextCursor = regexp.MustCompile(`rel="next";\s*results="true";\s*cursor="([^"]+)"`)
)

// secondsOf reads "15min" and "1.2s". Without a number, as in "every minute", it is one.
func secondsOf(text string) (seconds float64, ok bool) {
	found := timeSpan.FindStringSubmatch(text)
	if found == nil {
		return 0, false
	}
	count := 1.0
	if found[1] != "" {
		count, _ = strconv.ParseFloat(found[1], 64)
	}
	if strings.HasPrefix(found[2], "ms") || strings.HasPrefix(found[2], "mil") {
		return count / 1000, true
	}
	return count * map[byte]float64{'s': 1, 'm': 60, 'h': 3600, 'd': 86_400, 'w': 604_800}[found[2][0]], true
}

// https://monitor.io/docs/monitors-api.md and https://monitor.io/api/openapi.json
func readCronitor(r *remote) (all []*monitor, err error) {
	page, before, query := 1, 0, url.Values{"pageSize": {"1000"}, "withStatus": {"false"}}
	found, err := r.list("/api/monitors", query, "monitors", "page", func(answer map[string]any, _ http.Header, got int) string {
		total, isCounted := answer["total_monitor_count"].(json.Number)
		if isCounted && float64(got) >= amount(total) || !isCounted && got == before { // The page was empty.
			return ""
		}
		before = got
		page++
		return strconv.Itoa(page)
	})
	for _, one := range found {
		all = append(all, fromCronitor(one))
	}
	return all, err
}

// https://monitor.io/docs/monitors-api.md#yaml-configuration
func readCronitorFile(path string) (all []*monitor, err error) {
	text, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var groups map[string]map[string]map[string]any
	problem := fmt.Errorf("%s isn't YAML as Cronitor exports it", path)
	parts := yaml.NewDecoder(bytes.NewReader(text))
	if parts.Decode(&groups) != nil {
		return nil, problem
	}
	if parts.Decode(new(any)) != io.EOF {
		return nil, fmt.Errorf("%s has a second part after ---. Put it into its own file", path)
	}
	for _, group := range slices.Sorted(maps.Keys(groups)) {
		for _, key := range slices.Sorted(maps.Keys(groups[group])) {
			one := groups[group][key]
			if one == nil {
				one = map[string]any{}
			}
			one["key"], one["type"] = key, strings.TrimSuffix(group, "s")
			// Its values are of the same types as those of the API then.
			text, err := json.Marshal(one)
			if err != nil {
				return nil, problem
			}
			same, _ := decodeJSON(text)
			all = append(all, fromCronitor(same.(map[string]any)))
		}
	}
	return all, nil
}

func fromCronitor(from map[string]any) *monitor {
	m := &monitor{from: from, kind: "job"}
	m.open("request")
	what, platform, title := m.text("type"), m.text("platform"), m.text("name")
	if m.name = m.text("key"); what == "check" && title != "" {
		m.name = title // Nothing pings it, so its key doesn't matter.
	} else if title != "" && title != m.name {
		m.note("its title there is %s", title)
	}
	isWeb := false
	switch {
	case what == "job" || what == "heartbeat":
	case what == "check" && platform == "tcp":
		m.port(m.text("request.url"))
	case what == "check" && platform != "udp":
		m.kind, isWeb = "check", platform != "mcp"
		if m.address(m.text("request.url")); !isWeb {
			m.set("kind", "mcp")
		} else if platform == "browser" {
			m.note("it runs a browser there. Here the page's scripts don't run")
		}
	default:
		m.leaveOut(fmt.Sprintf("Hoofbeat has nothing like this %s %s", platform, what))
	}
	if m.kind == "" {
		return m
	}
	m.paused = m.take("paused") == true
	m.paused = m.take("disabled") == true || m.paused

	schedules := m.list("schedules")
	if one := m.text("schedule"); one != "" { // The older API and the YAML have only this one.
		schedules = append(schedules, one)
	}
	zone := m.text("timezone")
	for i, one := range schedules {
		schedule := oneLine(fmt.Sprint(one))
		if at := timeOfDay.FindStringSubmatch(schedule); at != nil {
			hour, _ := strconv.Atoi(at[1])
			minute, _ := strconv.Atoi(at[2])
			schedule = fmt.Sprintf("%d %d * * *", minute, hour)
		}
		span, _ := strings.CutPrefix(schedule, "every ")
		if seconds, isSpan := secondsOf(span); i > 0 {
			m.lost("a further schedule", schedule)
		} else if isSpan {
			m.every(seconds)
		} else if m.cron(schedule, zone); zone == "" && m.has("schedule") {
			m.note("it has the time zone of the account there. Add a timezone, or it is UTC")
		}
	}

	// Without a value, these are the documented defaults.
	grace, isGiven := m.from["grace_seconds"].(json.Number)
	if !isGiven && what == "job" {
		grace = "60"
	}
	if isGiven {
		delete(m.from, "grace_seconds")
	}
	if isGiven && m.kind != "job" && amount(grace) > 0 {
		m.lost("the setting grace_seconds", grace)
	}
	tolerated, missed := m.number("failure_tolerance"), m.number("schedule_tolerance")
	if m.kind == "job" {
		if grace != "" {
			m.setNumber("grace", amount(grace))
		}
		if missed != tolerated {
			m.note("it tolerates %v missed runs there. Here they count like failures, of which it tolerates %v", missed, tolerated)
		}
	} else if missed > 0 {
		m.lost("the setting schedule_tolerance", missed)
	}
	defer func() {
		if len(m.rules) > 0 {
			m.note("a run that doesn't send a number of its rules is skipped there. Here it has failed, if an earlier one sent it")
		}
	}()
	if tolerated > 0 {
		m.setNumber("failures", tolerated+1)
		defer func() {
			if len(m.rules) > 0 || m.has("limit") {
				m.note("a number that breaks a rule or a limit alerts at once there. Here it is one of the %v failures", tolerated+1)
			}
		}()
	}
	m.carry("request.timeout_seconds", "timeout", 1)
	assertions := m.list("assertions")
	for _, one := range assertions {
		if !m.assert(fmt.Sprint(one), what == "job", isWeb, amount(grace)) {
			m.lost("the assertion", one)
		}
	}
	if len(m.rules) > 0 {
		m.set("rules", strings.Join(m.rules, ", "))
	}
	if method := m.text("request.method"); isWeb {
		m.method(method)
	}
	m.secret("the request's body", m.take("request.body"))
	m.secret("the request's headers", m.take("request.headers"))
	m.secret("the request's cookies", m.take("request.cookies"))
	m.unlike("request.verify_ssl", "request.follow_redirects")
	m.finish("key attributes created initialized latest_event latest_events latest_issue latest_invocations metric_names badges next_expected_at passing running deleted_environments last_fired open_issue open_issue_count",
		"notify tags group environments statuspages realert_interval request.regions consecutive_alert_threshold")
	return m
}

// unlike says what Hoofbeat always does and the other tool can leave out.
func (m *monitor) unlike(certificates, redirects string) {
	if m.take(certificates) == false {
		m.note("it accepts a bad certificate there, and fails here")
	}
	if m.take(redirects) == false {
		m.note("it doesn't follow redirects there, and does here")
	}
}

// assert carries over one of Cronitor's assertions, if Hoofbeat has something that does the same.
func (m *monitor) assert(text string, isJob, isWeb bool, grace float64) bool {
	found := assertion.FindStringSubmatch(text)
	if found == nil {
		return false
	}
	subject, key, is, value := found[1], found[2], found[3], found[4]
	if len(value) > 1 && value[0] == '"' && strings.HasSuffix(value, `"`) {
		inner, err := strconv.Unquote(value)
		if err != nil { // Which quotes belong to the text?
			return false
		}
		value = inner
	} else if strings.HasPrefix(value, "'") || subject == "response.json" && strings.ContainsAny(value[:min(1, len(value))], "[{") {
		return false // The documentation doesn't say what the first is, and only plain values can be compared.
	} else if subject == "response.json" && is == "=" && json.Valid([]byte(value)) {
		value = asJSON(json.Number(value))
	}
	seconds, isSpan := secondsOf(value)
	number, err := strconv.ParseFloat(value, 64)
	if subject == "metric.duration" && !isSpan && err == nil { // Durations are in seconds.
		seconds, isSpan = number, true
	}
	isMost, how := is == "<" || is == "<=", map[string]string{"=": "equals", "contains": "contains"}[is]
	if (key != "") != (subject == "response.json" || subject == "response.header") {
		return false
	}
	switch {
	case subject == "metric.duration" && isJob && isMost && isSpan && !m.has("limit"):
		m.setNumber("limit", seconds+grace) // Their grace counts for this too.
	case m.kind == "job" && metric.MatchString(subject) && !aggregate.MatchString(subject) && !strings.Contains(is, "contains") && is != "!=" && len(m.rules) < 20:
		name := metric.FindStringSubmatch(subject)[1]
		if name == "duration" && isSpan {
			number, err = seconds, nil
		}
		if err != nil || math.IsInf(number, 0) || math.IsNaN(number) || slices.Contains([]string{"run", "seconds", "broke", "error_rate"}, name) { // Nothing sends an error rate.
			return false
		}
		m.rules = append(m.rules, name+" "+is+" "+strconv.FormatFloat(number, 'f', -1, 64))
	case !isWeb:
		return false
	case subject == "response.time" && isMost && isSpan && !m.has("slowest"):
		m.setNumber("slowest", seconds)
	case subject == "ssl_certificate.expires_in" && slices.Contains([]string{">", ">=", "="}, is) && isSpan && !m.has("certificateDays"):
		m.setNumber("certificateDays", seconds/86_400)
	case subject == "response.code" && is == "=":
		return m.status(value)
	case subject == "response.body" && is == "contains":
		return m.setText("contains", value)
	case subject == "response.json" && how != "" && jsonPath.MatchString(key):
		return m.compare("json", "jsonPath", key, how, value)
	case subject == "response.header" && how != "":
		return m.compare("header", "headerName", key, how, value)
	default:
		return false
	}
	return true
}

// asJSON writes a number as the server compares it: 1.50 is 1.5.
func asJSON(value any) string {
	text := fmt.Sprint(value)
	if _, isNumber := value.(json.Number); isNumber {
		if number, err := strconv.ParseFloat(text, 64); err == nil && math.Abs(number) < 1e21 && (number == 0 || math.Abs(number) > 1e-6) {
			return strconv.FormatFloat(number, 'f', -1, 64)
		}
	}
	return text
}

func (m *monitor) status(code string) bool {
	status, err := strconv.Atoi(code)
	if err != nil || status < 200 || status > 599 || m.has("status") {
		return false
	}
	m.set("status", status)
	return true
}

func (m *monitor) compare(start, field, key, how, value string) bool {
	before := m.fields
	if !m.setText(field, key) || how != "exists" && !m.setText(start+"Value", value) {
		m.fields = before
		return false
	}
	m.set(start+"Is", how)
	return true
}

func (m *monitor) port(address string) {
	host := strings.TrimSuffix(strings.TrimPrefix(address, "tcp://"), "/")
	m.kind = "check"
	_, port, err := net.SplitHostPort(host)
	if number, _ := strconv.Atoi(port); err != nil || number < 1 || number > 65_535 || host[0] == ':' || strings.ContainsAny(host, "/@?") || !m.setText("url", host) {
		m.leaveOut("its address isn't a host and a port")
	}
	m.set("kind", "tcp")
}

// https://healthchecks.io/docs/api/
func readHealthchecks(r *remote) (all []*monitor, err error) {
	found, err := r.list("/api/v3/checks/", url.Values{}, "checks", "", func(map[string]any, http.Header, int) string { return "" })
	for _, one := range found {
		if one["unique_key"] != nil {
			r.notes = []string{"A read-only key doesn't show who is alerted, so that is missing in these notes."}
		}
		m := &monitor{from: one, kind: "job"}
		title := m.text("name")
		if m.name = m.text("slug"); m.name == "" { // Pings by name use the slug.
			m.name = title
		} else if title != "" && title != m.name {
			m.note("its title there is %s", title)
		}
		m.paused = m.text("status") == "paused"
		zone := m.text("tz")
		if schedule := m.text("schedule"); schedule != "" {
			m.cron(schedule, zone)
		} else if seconds := m.number("timeout"); seconds > 0 {
			m.every(seconds)
		}
		// It is also the longest time of a run that says when it starts, and nothing shows which do:
		// https://healthchecks.io/docs/measuring_script_run_time/
		if grace := m.number("grace"); grace > 0 {
			m.setNumber("grace", grace)
			m.setNumber("limit", grace)
			m.note("its limit is the grace time. Raise it if its runs take longer and don't say there when they start")
		}
		m.finish("n_pings started last_ping next_ping last_duration badge_url uuid unique_key ping_url update_url pause_url resume_url",
			"tags channels methods manual_resume start_kw success_kw failure_kw filter_subject filter_body filter_http_body filter_default_fail")
		all = append(all, m)
	}
	return all, err
}

// https://uptimerobot.com/api/v3/ and https://cdn.uptimerobot.com/api/openapi.yaml
func readUptimeRobot(r *remote) (all []*monitor, err error) {
	found, err := r.list("/v3/monitors", url.Values{"limit": {"200"}}, "data", "cursor", func(answer map[string]any, _ http.Header, _ int) string {
		link, _ := answer["nextLink"].(string)
		if link == "" {
			return ""
		}
		// Only its cursor is used, because the link could lead to another server.
		if next, err := url.Parse(link); err == nil && next.Query().Get("cursor") != "" {
			return next.Query().Get("cursor")
		}
		return "unknown"
	})
	for _, one := range found {
		all = append(all, fromUptimeRobot(one))
	}
	return all, err
}

func fromUptimeRobot(from map[string]any) *monitor {
	m := &monitor{from: from, kind: "check"}
	m.name = m.text("friendlyName")
	m.open("config")
	m.open("regionalData")
	m.paused = strings.EqualFold(m.text("status"), "paused")
	address, port := m.text("url"), m.number("port")
	switch what := strings.ToUpper(describe(m.take("type"))); what {
	case "HTTP", "KEYWORD", "API":
		if m.address(address); m.kind != "" {
			m.webPage(what, strings.HasPrefix(strings.ToLower(address), "https:"))
		}
	case "PORT":
		if when := m.text("portAlertCondition"); when != "" && when != "CLOSED" {
			m.leaveOut("it alerts when the port is " + strings.ToLower(when))
			return m
		}
		address = strings.TrimSuffix(strings.TrimPrefix(address, "tcp://"), "/")
		if _, given, err := net.SplitHostPort(address); err != nil || given == "" {
			address = net.JoinHostPort(strings.Trim(address, "[]"), strconv.FormatFloat(port, 'f', -1, 64))
		}
		m.port(address)
	case "DNS":
		m.dns(address)
	case "HEARTBEAT":
		m.kind = "job"
		if _, isGiven := m.from["gracePeriod"].(json.Number); isGiven {
			m.setNumber("grace", m.number("gracePeriod"))
		}
	default:
		m.leaveOut("Hoofbeat has nothing like the type " + what)
	}
	if m.kind == "" {
		return m
	}
	if seconds := m.number("interval"); seconds > 0 {
		m.every(seconds)
	}
	if m.kind == "check" {
		m.carry("timeout", "timeout", 1)
	}
	m.finish("id userId currentStateDuration lastIncidentId lastIncident lastDayUptimes createDateTime sslBrand sslExpiryDateTime domainExpireDate heartbeatUrl apiKey autoThresholds regionalData.MANUAL_SELECTED regionalData.INFRASTRUCTURE "+
		// Those that count only for another type.
		"timeout gracePeriod successHttpResponseCodes checkSSLErrors followRedirections sslExpirationReminder domainExpirationReminder httpMethodType authType postValueType keywordType keywordCaseType responseTimeThresholdMode",
		"tags assignedAlertContacts groupId maintenanceWindows psps regionalData.REGION config.ipVersion config.applicationErrorRetries config.sslExpirationPeriodDays")
	return m
}

func (m *monitor) webPage(what string, isSecure bool) {
	// Another type can still have those of an earlier one.
	if what != "KEYWORD" {
		m.take("keywordValue")
	}
	if what != "API" {
		m.take("config.apiAssertions")
	}
	if keyword := m.text("keywordValue"); keyword != "" {
		if when := m.text("keywordType"); when != "ALERT_NOT_EXISTS" || !m.setText("contains", keyword) {
			m.lost("the keyword", keyword+", "+when)
		} else if how := describe(m.take("keywordCaseType")); how != "0" && how != "CaseSensitive" {
			m.note("the page must contain the keyword with the same capital letters here")
		}
	}
	assertions := takeAs[map[string]any](m, "config.apiAssertions")
	checks, _ := assertions["checks"].([]any)
	for _, one := range checks {
		check, _ := one.(map[string]any)
		property, how, target := fmt.Sprint(check["property"]), describe(check["comparison"]), ""
		value, isGiven := check["target"]
		switch value.(type) {
		case string, json.Number, bool:
			target = fmt.Sprint(value)
			if how == "equals" {
				target = asJSON(value)
			}
		case nil:
			target = "null"
		default:
			isGiven = false
		}
		isSame := (how == "exists" || isGiven && (how == "equals" || how == "contains")) && (assertions["logic"] == "AND" || len(checks) == 1)
		path, isJSON := strings.CutPrefix(property, "$.")
		isDone := isSame && isJSON && jsonPath.MatchString(path) && m.compare("json", "jsonPath", path, how, target)
		if !isDone && !(isSame && property == "status_code" && how == "equals" && m.status(target)) {
			m.lost("the assertion", property+" "+how+" "+target)
		}
	}
	if codes := describe(m.take("successHttpResponseCodes")); !m.status(codes) && codes != "" && codes != "2xx" && codes != "2xx, 3xx" {
		m.lost("the setting successHttpResponseCodes", codes)
	}
	slowest, highest := m.number("responseTimeThreshold"), 0.0
	for _, one := range takeAs[map[string]any](m, "regionalData.THRESHOLD") {
		highest = max(highest, amount(one))
	}
	if highest > 0 { // Those of the regions count there.
		slowest = highest
	}
	if mode := m.text("responseTimeThresholdMode"); mode == "auto" {
		m.lost("the setting responseTimeThresholdMode", mode)
	} else if slowest > 0 && mode != "off" {
		m.setNumber("slowest", slowest/1000)
	}
	m.method(m.text("httpMethodType"))
	m.secret("the request's body", m.take("postValueData"))
	m.secret("the request's headers", m.take("customHttpHeaders"))
	user, password := m.take("httpUsername"), m.take("httpPassword")
	if how := describe(m.take("authType")); how != "" && how != "NONE" || !isEmpty(user) || !isEmpty(password) {
		m.secret("the sign-in", "yes")
	}
	m.unlike("checkSSLErrors", "followRedirections")
	days, _ := m.from["config.sslExpirationPeriodDays"].([]any)
	if remind := m.take("sslExpirationReminder"); remind == false {
		m.set("certificateDays", 0)
	} else if len(days) > 0 {
		first := slices.MaxFunc(days, func(a, b any) int { return int(amount(a) - amount(b)) })
		m.setNumber("certificateDays", amount(first))
	}
	if remind := m.take("domainExpirationReminder"); remind == false {
		m.set("domainDays", 0)
	} else if remind == true && !isSecure {
		m.lost("the reminder about its domain, which needs https here,", "")
	}
}

// dns carries over one record, because a check looks at one.
func (m *monitor) dns(host string) {
	if strings.ContainsAny(host, "/@?:") || !m.setText("url", host) {
		m.leaveOut("its address isn't a name")
		return
	}
	m.set("kind", "dns")
	records := takeAs[map[string]any](m, "config.dnsRecords")
	defer func() {
		if !m.has("record") { // It would be looked up as an A record.
			m.leaveOut("Hoofbeat can't look up any of its records")
		}
	}()
	for _, record := range slices.Sorted(maps.Keys(records)) {
		values, _ := records[record].([]any)
		for _, value := range values {
			isKnown := slices.Contains([]string{"A", "AAAA", "CNAME", "MX", "TXT", "NS"}, record)
			isFirst := isKnown && !m.has("record")
			if isFirst {
				m.set("record", record)
			}
			if !isFirst || !m.setText("recordValue", fmt.Sprint(value)) {
				m.lost("the "+record+" record", value)
			}
		}
	}
}

func readSentry(r *remote) (all []*monitor, err error) {
	// https://docs.sentry.io/api/pagination/
	next := func(_ map[string]any, header http.Header, _ int) string {
		return append(nextCursor.FindStringSubmatch(header.Get("Link")), "", "")[1]
	}
	start := "/api/0/organizations/" + url.PathEscape(r.org)
	// https://docs.sentry.io/api/crons/retrieve-monitors-for-an-organization/ where -1 is every project.
	found, err := r.list(start+"/monitors/", url.Values{"project": {"-1"}}, "", "cursor", next)
	if err != nil {
		return nil, err
	}
	for _, one := range found {
		all = append(all, fromSentryCron(one))
	}
	// https://docs.sentry.io/api/monitors/fetch-an-organizations-monitors/
	found, err = r.list(start+"/detectors/", url.Values{"type": {"uptime_domain_failure"}, "per_page": {"100"}, "project": {"-1"}}, "", "cursor", next)
	if err == errNotFound {
		r.notes = []string{"This Sentry has no list of uptime monitors, so only cron monitors are here."}
		return all, nil
	}
	for _, one := range found {
		if one["type"] == "uptime_domain_failure" {
			all = append(all, fromSentryUptime(one))
		}
	}
	return all, err
}

func fromSentryCron(from map[string]any) *monitor {
	m := &monitor{from: from, kind: "job"}
	m.name = m.text("slug")
	if title := m.text("name"); title != m.name {
		m.note("its title there is %s", title)
	}
	status := m.text("status")
	if m.paused = status == "disabled"; strings.Contains(status, "deletion") {
		m.leaveOut("it is being deleted there")
		return m
	}
	m.open("config")
	zone := m.text("config.timezone")
	switch schedule := m.take("config.schedule").(type) {
	case string:
		m.cron(oneLine(schedule), zone)
	case []any:
		text := describe(schedule)
		count, unit, _ := strings.Cut(text, ", ")
		if days := map[string]int{"month": 30, "year": 365}[unit]; days > 0 {
			m.note("a %s is %d days here", unit, days)
			seconds, _ := secondsOf(count + "d")
			m.every(seconds * float64(days))
		} else if seconds, isSpan := secondsOf(count + unit); isSpan {
			m.every(seconds)
		} else {
			m.lost("the schedule", text)
		}
	case nil:
	default:
		m.lost("the schedule", schedule)
	}
	if _, isGiven := m.from["config.checkin_margin"].(json.Number); isGiven {
		m.setNumber("grace", 60*m.number("config.checkin_margin"))
	} else {
		m.note("it names no check-in margin, so its grace time is 5 minutes here")
	}
	if m.carry("config.max_runtime", "limit", 60); !m.has("limit") {
		m.note("it names no longest time of a run, so that is 24 hours here")
	}
	m.carry("config.failure_issue_threshold", "failures", 1)
	m.carry("config.recovery_threshold", "recoveries", 1)
	environments := m.list("environments")
	// Those that are active first, in case one is there twice.
	for _, isDisabled := range []bool{false, true} {
		for _, one := range environments {
			environment, _ := one.(map[string]any)
			name, status := describe(environment["name"]), describe(environment["status"])
			if strings.Contains(status, "deletion") || (status == "disabled") != isDisabled {
				continue
			}
			known := len(m.envs)
			m.environment(name)
			if isDisabled && len(m.envs) > known {
				m.pausedEnvs = append(m.pausedEnvs, m.envs[known])
				m.note("it is disabled in the environment %s there, so that is only a comment here", name)
			} else if environment["isMuted"] == true {
				m.note("it is muted in the environment %s there", name)
			}
		}
	}
	if len(environments) > 0 && len(m.envs) == 0 {
		m.leaveOut("it has no environment that Hoofbeat can use")
	}
	if m.take("isUpserting") == true {
		m.note("its code sends its settings with each run. They replace those of the file, so change them there")
	}
	m.finish("id dateCreated config.schedule_type", "owner project isMuted config.alert_rule_id")
	return m
}

func (m *monitor) environment(value any) {
	name := describe(value)
	if name == "" || slices.Contains(m.envs, name) { // Jobs tell capital letters apart.
		return
	}
	if !new(monitor).setText("env", name) {
		m.lost("the environment", name)
		return
	}
	m.envs = append(m.envs, name)
}

func fromSentryUptime(from map[string]any) *monitor {
	m := &monitor{from: from, kind: "check"}
	m.name = m.text("name")
	m.paused = m.take("enabled") == false
	m.open("config")
	sources := m.list("dataSources")
	first, _ := append(sources, nil)[0].(map[string]any)
	m.from["request"] = first["queryObj"]
	m.open("request")
	if m.address(m.text("request.url")); m.kind == "" {
		return m
	}
	m.environment(m.take("config.environment"))
	if seconds := m.number("request.intervalSeconds"); seconds > 0 {
		m.every(seconds)
	}
	m.carry("request.timeoutMs", "timeout", 0.001)
	m.carry("config.downtimeThreshold", "failures", 1)
	m.carry("config.recoveryThreshold", "recoveries", 1)
	m.method(m.text("request.method"))
	m.secret("the request's body", m.take("request.body"))
	headers := map[string]any{}
	pairs := m.list("request.headers")
	for _, one := range pairs {
		pair, _ := one.([]any)
		headers[describe(append(pair, "")[0])] = true
	}
	m.secret("the request's headers", headers)
	m.finish("id type createdBy dateCreated dateUpdated latestGroup conditionGroup config.mode request.traceSampling request.responseCaptureEnabled",
		"owner workflowIds projectId")
	return m
}
