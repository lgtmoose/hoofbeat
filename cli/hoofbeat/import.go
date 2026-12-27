package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"maps"
	"math"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"go.yaml.in/yaml/v3"
)

const (
	maxPages  = 100
	maxAnswer = 20_000_000
)

func runImport(args []string) int {
	flags := flag.NewFlagSet("import", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	output := flags.String("o", "", "")
	address := flags.String("url", "", "")
	org := flags.String("org", "", "")
	file := flags.String("file", "", "")
	source := flags.String("source", "", "")
	words, code, ok := parse(flags, args)
	if !ok {
		return code
	}
	name := strings.Join(words, " ")
	from := &remote{tool: tools[name], org: *org}
	if from.read == nil || *file != "" && name != "cronitor" || (name == "sentry") != (*org != "") {
		return misuse("Use: hoofbeat import cronitor [--file <path>], healthchecks, uptimerobot, or sentry --org <name>, with [-o <path>].")
	}
	from.key = strings.TrimSpace(os.Getenv(from.keyName))
	fail := func(err error) int {
		fmt.Fprintln(os.Stderr, "hoofbeat: "+from.clean(oneLine(err.Error()))+". Nothing was written.")
		return 2
	}
	if _, err := os.Lstat(*output); *output != "" && err == nil {
		return fail(fmt.Errorf("%s is there already", *output))
	}
	var monitors []*monitor
	var err error
	if *file != "" {
		monitors, err = readCronitorFile(*file)
	} else if err = from.start(*address); err == nil {
		monitors, err = from.read(from)
	}
	if err == nil && len(monitors) == 0 {
		err = errors.New("there are no monitors")
	}
	if err != nil {
		return fail(err)
	}
	if *source == "" {
		*source = "imported-from-" + name
	}
	text, notes := settingsFile(name, *source, from.notes, monitors)
	if *output == "" {
		if _, err := fmt.Print(from.clean(text)); err != nil {
			fmt.Fprintln(os.Stderr, "hoofbeat: don't use the output, as it isn't complete: "+oneLine(err.Error()))
			return 2
		}
	} else {
		// Without O_EXCL, a file that appeared in the meantime would be lost.
		written, err := os.OpenFile(*output, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			return fail(err)
		}
		_, err = written.WriteString(from.clean(text))
		if err = errors.Join(err, written.Close()); err != nil {
			_ = os.Remove(*output) // Half a file would set up half of the monitors.
			return fail(err)
		}
	}
	fmt.Fprint(os.Stderr, from.clean(notes))
	return 0
}

// remote is the other tool's API, which is only ever asked with GET.
type remote struct {
	tool
	address, org, key string
	notes             []string // About all monitors.
	http              http.Client
}

func (r *remote) start(address string) error {
	if address == "" {
		address = r.origin
	}
	parsed, err := url.Parse(address)
	if err != nil || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" {
		return errors.New("--url must be an address such as https://checks.example.com")
	}
	isLocal := slices.Contains([]string{"localhost", "127.0.0.1", "::1"}, parsed.Hostname())
	if parsed.Scheme != "https" && (parsed.Scheme != "http" || !isLocal) {
		return errors.New("--url must start with https://, or others could read the key")
	}
	if r.key == "" {
		return fmt.Errorf("%s is not set", r.keyName)
	}
	r.address = strings.TrimRight(parsed.String(), "/")
	r.http.Timeout = 30 * time.Second
	// Another server must not get the key.
	r.http.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return nil
}

func (r *remote) clean(text string) string {
	if len(r.key) < 8 { // It would be found in other words.
		return text
	}
	return strings.ReplaceAll(text, r.key, "<key>")
}

var errNotFound = errors.New("the address isn't there (404). Is it right?")

func (r *remote) get(path string, query url.Values) (answer any, header http.Header, err error) {
	request, err := http.NewRequest("GET", r.address+path+"?"+query.Encode(), nil)
	if err != nil {
		return nil, nil, errors.New("the address can't be asked")
	}
	r.sign(request, r.key)
	request.Header.Set("Accept", "application/json")
	request.Header.Set("User-Agent", "hoofbeat-cli")
	host := request.URL.Host
	response, err := r.http.Do(request)
	if err != nil {
		return nil, nil, fmt.Errorf("%s can't be reached: %w", host, errors.Unwrap(err))
	}
	defer response.Body.Close()
	switch status := response.StatusCode; {
	case status == 401 || status == 403:
		return nil, nil, fmt.Errorf("%s refused the key in %s (%d)", host, r.keyName, status)
	case status == 404:
		return nil, nil, errNotFound
	case status == 429:
		return nil, nil, fmt.Errorf("%s wants fewer requests (429). Try again in some minutes", host)
	case status >= 300 && status < 400:
		return nil, nil, fmt.Errorf("%s answered %d, a redirect. Give its final address with --url", host, status)
	case status != 200:
		return nil, nil, fmt.Errorf("%s answered %d", host, status)
	}
	text, err := io.ReadAll(io.LimitReader(response.Body, maxAnswer+1))
	if err != nil {
		return nil, nil, fmt.Errorf("the answer broke off: %w", err)
	}
	if len(text) > maxAnswer {
		return nil, nil, errors.New("the answer is larger than 20 MB")
	}
	answer, err = decodeJSON(text)
	return answer, response.Header, err
}

func decodeJSON(text []byte) (answer any, err error) {
	decoder := json.NewDecoder(bytes.NewReader(text))
	decoder.UseNumber()
	if decoder.Decode(&answer) != nil {
		return nil, errors.New("the answer isn't JSON. Is the address right?")
	}
	return answer, nil
}

// list reads all pages. `next` says what `parameter` is for the page after this one, if there is one.
func (r *remote) list(path string, query url.Values, field, parameter string, next func(answer map[string]any, header http.Header, got int) string) (all []map[string]any, err error) {
	for range maxPages {
		answer, header, err := r.get(path, query)
		if err != nil {
			return nil, err
		}
		outer, _ := answer.(map[string]any)
		if field != "" {
			answer = outer[field]
		}
		items, isList := answer.([]any)
		for _, item := range items {
			one, isObject := item.(map[string]any)
			all, isList = append(all, one), isList && isObject
		}
		if !isList {
			return nil, errors.New("the answer isn't a list of monitors. Is the address right?")
		}
		following := next(outer, header, len(all))
		if following == "" {
			return all, nil
		}
		if len(items) == 0 {
			break
		}
		query.Set(parameter, following)
	}
	return nil, fmt.Errorf("the list of monitors has no end after %d", len(all))
}

// monitor is one of the other tool on its way into the file. What is still in `from` at the end
// wasn't carried over.
type monitor struct {
	name, kind string // Without a kind, it is left out.
	from       map[string]any
	fields     []*yaml.Node
	envs       []string
	rules      []string
	notes      []string
	paused     bool
	pausedEnvs []string
}

// takeAs leaves a value of another type where it is, so that it is named at the end.
func takeAs[T any](m *monitor, name string) T {
	value, isRight := m.from[name].(T)
	if isRight {
		delete(m.from, name)
	}
	return value
}

func (m *monitor) take(name string) any {
	value := m.from[name]
	delete(m.from, name)
	return value
}

func (m *monitor) text(name string) string { return strings.TrimSpace(takeAs[string](m, name)) }

func (m *monitor) list(name string) []any { return takeAs[[]any](m, name) }

func (m *monitor) number(name string) float64 { return amount(takeAs[json.Number](m, name)) }

func amount(value any) float64 {
	number, _ := value.(json.Number)
	found, _ := number.Float64()
	return found
}

// open puts the settings in an object next to the others, as `name.setting`.
func (m *monitor) open(name string) {
	if inner, isObject := m.from[name].(map[string]any); isObject {
		delete(m.from, name)
		for key, value := range inner {
			m.from[name+"."+key] = value
		}
	}
}

func (m *monitor) note(format string, values ...any) {
	m.notes = append(m.notes, fmt.Sprintf(format, values...))
}

func (m *monitor) lost(what string, value any) {
	if text := describe(value); text != "" {
		what += " (" + text + ")"
	}
	m.note("%s isn't carried over", what)
}

// secret names what is there, but never shows it.
func (m *monitor) secret(what string, value any) {
	if named, isObject := value.(map[string]any); isObject && len(named) > 0 {
		what += " (" + describe(strings.Join(slices.Sorted(maps.Keys(named)), ", ")) + ")"
	}
	if !isEmpty(value) {
		m.note("not carried over, because it can be secret: %s. Add it with ${NAME}", what)
	}
}

func (m *monitor) leaveOut(why string) {
	m.kind, m.notes = "", []string{"left out: " + why}
}

func (m *monitor) has(name string) bool {
	for i := 0; i < len(m.fields); i += 2 {
		if m.fields[i].Value == name {
			return true
		}
	}
	return false
}

func (m *monitor) set(name string, value any) {
	node := &yaml.Node{}
	if number, isNumber := value.(json.Number); isNumber {
		node = &yaml.Node{Kind: yaml.ScalarNode, Value: number.String()}
	} else {
		_ = node.Encode(value)
	}
	m.fields = append(m.fields, &yaml.Node{Kind: yaml.ScalarNode, Value: name}, node)
}

// setText refuses what the server or sync would refuse, or would fill in from the environment.
func (m *monitor) setText(name, value string) bool {
	most := map[string]int{"url": 2000, "recordValue": 1000}[name]
	if value == "" || m.has(name) || size(value) > max(most, 200) || oneLine(value) != value || strings.Contains(value, "${") {
		return false
	}
	m.set(name, value)
	return true
}

const tenYears = 316_224_000

var ranges = map[string][2]float64{
	"grace": {0, tenYears}, "limit": {1, tenYears}, "failures": {1, 1000}, "recoveries": {1, 1000},
	"timeout": {1, 30}, "slowest": {0.1, 30}, "certificateDays": {0, 365},
}

// setNumber takes the nearest value that Hoofbeat allows.
func (m *monitor) setNumber(name string, value float64) {
	allowed := value
	if name != "slowest" {
		allowed = math.Ceil(value)
	}
	allowed = min(max(allowed, ranges[name][0]), ranges[name][1])
	if allowed != value {
		m.note("%s is %v here, because %v isn't possible", name, allowed, value)
	}
	m.set(name, json.Number(strconv.FormatFloat(allowed, 'f', -1, 64)))
}

// carry sets a number that isn't 0, `times` as large.
func (m *monitor) carry(from, to string, times float64) {
	if value := m.number(from); value > 0 {
		m.setNumber(to, value*times)
	}
}

func (m *monitor) every(seconds float64) {
	allowed := min(max(math.Ceil(seconds), map[string]float64{"job": 60, "check": 30}[m.kind]), tenYears)
	schedule := fmt.Sprintf("every %.0f seconds", allowed)
	for _, unit := range []string{"minute", "hour", "day"} {
		if length, _ := secondsOf(unit); math.Mod(allowed, length) == 0 {
			schedule = strings.Replace(fmt.Sprintf("every %.0f %ss", allowed/length, unit), " 1 "+unit+"s", " 1 "+unit, 1)
		}
	}
	if allowed != seconds {
		m.note("it runs %s here, because every %v seconds isn't possible", schedule, seconds)
	}
	m.set("schedule", schedule)
}

func (m *monitor) cron(schedule, zone string) {
	if word := cronWords[strings.ToLower(schedule)]; word != "" {
		schedule = word
	}
	if same := cronOf(schedule); same == "" || needsBothDays(same) || !m.setText("schedule", same) {
		m.lost("the schedule", strings.TrimSpace(schedule+" "+zone))
	} else if zone != "" && !m.setText("timezone", zone) {
		m.lost("the time zone", zone)
	}
}

func (m *monitor) address(given string) {
	parsed, err := url.Parse(given)
	if err != nil {
		parsed = &url.URL{}
	}
	if parsed.User != nil {
		m.secret("the user name and password in its address", "yes")
		parsed.User = nil
	}
	if parsed.RawQuery != "" {
		m.note("its address has a ?. If a secret follows, put ${NAME} there instead")
	}
	// ${NAME} from elsewhere must not get anything out of the environment.
	isWeb := parsed.Host != "" && (parsed.Scheme == "https" || parsed.Scheme == "http")
	if !isWeb || !m.setText("url", strings.ReplaceAll(parsed.String(), "${", "$%7B")) {
		m.leaveOut("its address can't be used")
	}
}

func (m *monitor) method(method string) {
	method = strings.ToUpper(method)
	if method == "HEAD" && (m.has("contains") || m.has("jsonPath")) {
		m.note("it sends GET instead of HEAD, which gets no page to look at")
	} else if slices.Contains([]string{"HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"}, method) {
		m.set("method", method)
	} else if method != "" && method != "GET" {
		m.lost("the method", method)
	}
}

// finish names what is left. The value is shown only if the setting surely holds no secret.
func (m *monitor) finish(ignored, shown string) {
	for _, name := range slices.Sorted(maps.Keys(m.from)) {
		value := m.from[name]
		if isEmpty(value) || slices.Contains(strings.Fields(ignored), name) {
			continue
		}
		if !slices.Contains(strings.Fields(shown), name) {
			value = nil
		}
		m.lost("the setting "+name, value)
	}
}

func isEmpty(value any) bool {
	switch value := value.(type) {
	case []any:
		return len(value) == 0
	case map[string]any:
		return len(value) == 0
	}
	return value == nil || value == false || value == "" || value == json.Number("0")
}

// describe shows a setting on one line. Of an object it shows only its name.
func describe(value any) string {
	text := fmt.Sprint(value)
	switch value := value.(type) {
	case nil:
		return ""
	case []any:
		var all []string
		for _, one := range value {
			all = append(all, describe(one))
		}
		text = strings.Join(all, ", ")
	case map[string]any:
		text = "…"
		for _, name := range []string{"alertContactId", "friendlyName", "name"} {
			if value[name] != nil {
				text = describe(value[name])
			}
		}
	}
	if line := []rune(oneLine(text)); len(line) > 200 {
		return string(line[:200]) + "…"
	}
	return oneLine(text)
}

func oneLine(text string) string { return strings.Join(strings.Fields(printable(text)), " ") }

// size is how the server counts characters.
func size(text string) int { return len(utf16.Encode([]rune(text))) }

// label is its name as Hoofbeat takes it.
func (m *monitor) label() string {
	// ${NAME} would be filled in, and the end is for a number.
	name := []rune(strings.ReplaceAll(oneLine(m.name), "${", "$("))
	for size(string(name)) > 190 {
		name = name[:len(name)-1]
	}
	if label := strings.TrimSpace(string(name)); label != "" {
		return label
	}
	return "unnamed"
}

// settingsFile also returns the notes that are in its comments.
func settingsFile(tool, source string, general []string, monitors []*monitor) (file, notes string) {
	names, parts := namer{}, map[string]string{}
	// Pings use the names of jobs, so those come first, and before them those that run.
	labels := map[*monitor]string{}
	for _, isPaused := range []bool{false, true} {
		for _, m := range monitors {
			isOff := m.paused || len(m.envs) > 0 && len(m.pausedEnvs) == len(m.envs)
			if label := m.label(); m.kind == "job" && isOff == isPaused && !names[label] {
				labels[m] = names.unique(label)
			}
		}
	}
	for _, m := range monitors {
		label := labels[m]
		if label == "" {
			label = m.label()
		}
		if m.kind != "" {
			if labels[m] == "" {
				label = names.unique(label)
			}
			if label != m.name {
				m.note("it is called %q there. Whatever pings it must use the new name", describe(m.name))
			}
			if m.paused {
				m.note("it is paused there, so it is only a comment here. Take the # and the space after it away to use it")
			}
		}
		for _, note := range m.notes {
			line := label + ": " + oneLine(note) + "\n"
			notes += line
			parts[m.kind] += "  # " + line
		}
		if m.kind == "" {
			continue
		}
		if len(m.envs) == 0 {
			m.envs = []string{"production"}
		}
		for _, env := range m.envs {
			entry := &monitor{}
			entry.set("name", label)
			if env != "production" {
				entry.set("env", env)
			}
			text, _ := yaml.Marshal([]*yaml.Node{{Kind: yaml.MappingNode, Content: append(entry.fields, m.fields...)}})
			for line := range strings.Lines(string(text)) {
				if m.paused || slices.Contains(m.pausedEnvs, env) {
					line = "# " + line
				}
				parts[m.kind] += "  " + line
			}
		}
	}
	file = "# Made by hoofbeat import " + tool + ". Read the comments before you use it with hoofbeat sync.\n"
	for _, note := range general {
		file += "# " + note + "\n"
		notes = note + "\n" + notes
	}
	head, _ := yaml.Marshal(map[string]string{"source": source})
	file += string(head)
	for _, kind := range []string{"job", "check"} {
		if parts[kind] != "" {
			file += kind + "s:\n" + parts[kind]
		}
	}
	return file + parts[""], notes
}
