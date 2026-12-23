//go:build unix

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

const fixture = `# my jobs
MAILTO = "me@example.com"
0 2 * * * /usr/local/bin/backup.sh --full
*/5 * * * *	cd /app && ./bin/it's "100\%" >/dev/null 2>&1
  @Daily cat%line one%line two
@reboot /opt/start
CRON_TZ='America/New_York'
SHELL=/bin/bash
0 9 1,15 jan-mar mon-fri php /app/artisan report:send # weekly
-0 4 * * * -q nice -n 5 FOO=1 python3 /srv/backup.py
0 3 * * * '/opt/my tools/hoofbeat' exec --limit 5 'backup' -- /x
1~30 * * * * rand
@sometimes odd
0 3 * *
not a line
`

func TestParseCrontab(t *testing.T) {
	jobs, unknown := parseCrontab(fixture, false, namer{})
	var got []string
	for _, job := range jobs {
		if job.watched {
			got = append(got, job.name+" is watched")
			continue
		}
		got = append(got, job.name+": "+job.wrap("/bin/hoofbeat", "UTC"))
	}
	want := []string{
		`backup-2: 0 2 * * * /bin/hoofbeat exec --schedule '0 2 * * *' --timezone UTC backup-2 -- /bin/sh -c '/usr/local/bin/backup.sh --full'`,
		`it: */5 * * * *	/bin/hoofbeat exec --schedule '*/5 * * * *' --timezone UTC it -- /bin/sh -c 'cd /app && ./bin/it'\''s "100\%" >/dev/null 2>&1'`,
		`cat:   @Daily /bin/hoofbeat exec --schedule '0 0 * * *' --timezone UTC cat -- /bin/sh -c 'cat'%line one%line two`,
		`start: @reboot /bin/hoofbeat exec start -- /bin/sh -c '/opt/start'`,
		`artisan: 0 9 1,15 jan-mar mon-fri /bin/hoofbeat exec --schedule '0 9 1,15 jan-mar mon-fri' --timezone America/New_York artisan -- /bin/bash -c 'php /app/artisan report:send # weekly'`,
		`backup-3: -0 4 * * * -q /bin/hoofbeat exec --schedule '0 4 * * *' --timezone America/New_York backup-3 -- /bin/bash -c 'nice -n 5 FOO=1 python3 /srv/backup.py'`,
		`backup is watched`,
		`rand: 1~30 * * * * /bin/hoofbeat exec rand -- /bin/bash -c 'rand'`,
		`odd: @sometimes /bin/hoofbeat exec odd -- /bin/bash -c 'odd'`,
	}
	equal(t, "lines", strings.Join(got, "\n"), strings.Join(want, "\n"))
	if !slices.Equal(unknown, []int{14, 15}) {
		t.Errorf("unknown lines: %v", unknown)
	}
}

func TestParseSystemCrontab(t *testing.T) {
	jobs, _ := parseCrontab("17 *\t* * *\troot\tcd / && run-parts --report /etc/cron.hourly\n@daily www-data test -x /a || /b/c.php\n", true, namer{})
	equal(t, "line", jobs[0].wrap("/my tools/100%/hoofbeat", ""),
		"17 *\t* * *\troot\t"+`'/my tools/100\%/hoofbeat' exec cron.hourly -- /bin/sh -c 'cd / && run-parts --report /etc/cron.hourly'`)
	equal(t, "name", jobs[1].name, "c")
	equal(t, "before", jobs[1].before, "@daily www-data ")
}

// cronRuns does what cron does with a line: \% becomes %, and what follows the first other % is
// the input, where each % starts a new line.
func cronRuns(t *testing.T, line, dsn string) string {
	t.Helper()
	command, input := splitInput(line)
	input = strings.ReplaceAll(strings.TrimPrefix(input, "%"), "%", "\n")
	child := exec.Command("/bin/sh", "-c", strings.ReplaceAll(command, `\%`, "%"))
	child.Env = append(os.Environ(), "BE_HOOFBEAT=1", "HOOFBEAT_DSN="+dsn)
	child.Stdin = strings.NewReader(input)
	text, err := child.CombinedOutput()
	if err != nil {
		t.Fatalf("%s: %v %s", line, err, text)
	}
	return string(text)
}

func TestWrappedLinesDoTheSame(t *testing.T) {
	dsn := newServer(t).dsn()
	for _, command := range []string{
		`echo 'one  two' "$HOME" it\'s $((1+2)) # comment`,
		`echo 100\% \\ '\n' && echo "a'b" | tr a-z A-Z; echo $0 >/dev/null`,
		`cat; echo end%first line%second "line"`,
		`FOO='x y' sh -c 'echo "$FOO"'`,
		`(echo a; echo b) | sort -r`,
	} {
		jobs, _ := parseCrontab("* * * * * "+command, false, namer{})
		wrapped := strings.TrimPrefix(jobs[0].wrap(os.Args[0], "UTC"), "* * * * * ")
		equal(t, command, cronRuns(t, wrapped, dsn), cronRuns(t, command, dsn))
	}
}

// machine is a folder with its own crontab, /etc and settings, so that this machine's stay as they are.
type machine struct {
	t        *testing.T
	crontab  string
	settings []string
}

func newMachine(t *testing.T, crontab string) machine {
	folder := t.TempDir()
	m := machine{t, filepath.Join(folder, "tab"), []string{
		"PATH=" + filepath.Join(folder, "bin") + ":/usr/bin:/bin", "HOME=" + folder, "XDG_CONFIG_HOME=",
		"FAKE_CRONTAB=" + filepath.Join(folder, "tab"), "FAKE_ETC=" + filepath.Join(folder, "etc"),
		"HOOFBEAT_DSN=https://secretkey@example.com/1",
	}}
	m.program("crontab", `if [ "$1" = -l ]; then [ -f "$FAKE_CRONTAB" ] && exec cat "$FAKE_CRONTAB"; echo "no crontab for you" >&2; exit 1; fi
[ "$1" = - ] && cat >"$FAKE_CRONTAB"`)
	m.program("systemctl", "exit 0")
	m.program("kubectl", "exit 1")
	if crontab != "" {
		m.write("tab", crontab)
	}
	return m
}

func (m machine) write(name, text string) {
	path := filepath.Join(filepath.Dir(m.crontab), name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		m.t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o755); err != nil {
		m.t.Fatal(err)
	}
}

func (m machine) program(name, script string) { m.write("bin/"+name, "#!/bin/sh\n"+script+"\n") }

func (m machine) discover(args ...string) outcome {
	m.t.Helper()
	return finish(m.t, hoofbeat(m.settings, append([]string{"discover"}, args...)...))
}

func (m machine) read() string {
	text, _ := os.ReadFile(m.crontab)
	return string(text)
}

func TestApplyAndUndo(t *testing.T) {
	m := newMachine(t, fixture)
	shown := m.discover()
	contains(t, shown.stdout, "- 0 2 * * * /usr/local/bin/backup.sh --full\n")
	contains(t, shown.stdout, "Line 15 isn't understood")
	equal(t, "after looking", m.read(), fixture)

	one := m.discover("--apply", "artisan")
	equal(t, "code", one.code, 0)
	contains(t, one.stdout, "+ HOOFBEAT_DSN=https://<key>@example.com/1\n")
	equal(t, "wrapped lines", strings.Count(m.read(), "exec --schedule"), 1)
	if !strings.HasPrefix(m.read(), "HOOFBEAT_DSN=https://secretkey@example.com/1\n# my jobs\n") {
		t.Errorf("no DSN at the top:\n%s", m.read())
	}
	all := m.discover("--apply")
	equal(t, "code", all.code, 0)
	if strings.Contains(shown.stdout+one.stdout+all.stdout, "secretkey") {
		t.Error("the key is shown")
	}
	equal(t, "DSNs", strings.Count(m.read(), "HOOFBEAT_DSN="), 1)
	equal(t, "wrapped lines", strings.Count(m.read(), " exec "), 9)
	contains(t, m.discover("--apply").stdout, "Nothing to change.")

	equal(t, "code", m.discover("--undo").code, 0)
	equal(t, "after both changes are undone", m.read(), fixture)
	equal(t, "a second undo", m.discover("--undo").code, 1)
}

func TestUndoLeavesLaterChangesAlone(t *testing.T) {
	m := newMachine(t, "0 2 * * * backup\n")
	m.discover("--apply")
	edited := m.read() + "0 3 * * * new\n"
	m.write("tab", edited)
	got := m.discover("--undo")
	equal(t, "code", got.code, 1)
	contains(t, got.stderr, "crontab.before")
	equal(t, "crontab", m.read(), edited)
}

func TestApplyRefuses(t *testing.T) {
	m := newMachine(t, "0 2 * * * backup\n")
	equal(t, "unknown job", m.discover("--apply", "other").code, 1)
	m.settings = append(m.settings, "HOOFBEAT_DSN=")
	contains(t, m.discover("--apply").stderr, "first set HOOFBEAT_DSN")
	m.settings = append(m.settings, "HOOFBEAT_DSN=https://secretkey@example.com/1")
	// An unreadable crontab isn't an empty one.
	m.program("crontab", `[ "$1" = -l ] && echo "you may not use this program" >&2; exit 1`)
	got := m.discover("--apply")
	equal(t, "code", got.code, 1)
	contains(t, got.stderr, "you may not use this program")
	m.program("crontab", `[ "$1" = -l ] && exec cat "$FAKE_CRONTAB"; echo "bad minute" >&2; exit 1`)
	got = m.discover("--apply")
	equal(t, "code", got.code, 1)
	contains(t, got.stderr, "bad minute")
	equal(t, "crontab", m.read(), "0 2 * * * backup\n")
	equal(t, "undo", m.discover("--undo").code, 1)
}

func TestOtherSources(t *testing.T) {
	m := newMachine(t, "")
	contains(t, m.discover().stdout, "No scheduled jobs found here.")
	m.write("etc/crontab", "0 1 * * * root /sbin/system\n")
	m.write("etc/cron.d/app", "CRON_TZ=Asia/Tokyo\n0 1 * * * www /srv/\x1b[31mapp\n")
	m.write("etc/cron.d/.placeholder", "0 1 * * * root hidden\n")
	m.program("systemctl", `case "$*" in
*timer*) echo 'Unit=logrotate.service
TimersCalendar={ OnCalendar=*-*-* 00:00:00 ; next_elapse=Thu 2026-12-24 00:00:00 UTC }
Id=logrotate.timer

Unit=tmp.service
TimersMonotonic={ OnUnitActiveUSec=1d ; next_elapse=0 }
Id=tmp.timer' ;;
*logrotate*) echo 'ExecStart={ path=/usr/sbin/logrotate ; argv[]=/usr/sbin/logrotate /etc/logrotate.conf ; ignore_errors=no ; start_time=[n/a] }' ;;
*) echo 'ExecStart={ path=/bin/hoofbeat ; argv[]=/bin/hoofbeat exec tmp -- clean ; ignore_errors=no ; start_time=[n/a] }' ;;
esac`)
	m.program("kubectl", `case "$*" in *--all-namespaces*) echo forbidden >&2; exit 1 ;; esac
echo '{"items":[{"metadata":{"name":"report","namespace":"shop"},"spec":{"schedule":"@daily","timeZone":"Asia/Tokyo","jobTemplate":{"spec":{"template":{"spec":{"containers":[{"command":["node","report.js"],"args":["--all"]}]}}}}}},
{"metadata":{"name":"plain","namespace":"shop"},"spec":{"schedule":"*/5 * * * *","jobTemplate":{"spec":{"template":{"spec":{"containers":[{"image":"x"}]}}}}}}]}'`)
	got := m.discover()
	for _, part := range []string{
		"--schedule '0 1 * * *' --timezone UTC system -- /bin/sh -c '/sbin/system'\n",
		"--timezone Asia/Tokyo", "- 0 1 * * * www /srv/?[31mapp\n",
		"  logrotate.timer  OnCalendar=*-*-* 00:00:00\n    - /usr/sbin/logrotate /etc/logrotate.conf\n    + hoofbeat exec logrotate -- <the command above>\n",
		"  tmp.timer  OnUnitActiveUSec=1d\n    - /bin/hoofbeat exec tmp -- clean\n    is watched already\n",
		"  shop/report  @daily Asia/Tokyo\n    - node report.js --all\n    + hoofbeat exec --schedule '0 0 * * *' --timezone Asia/Tokyo report -- <the command above>\n",
		"  shop/plain  */5 * * * *\n    - <the image's ENTRYPOINT>\n    + hoofbeat exec --schedule '*/5 * * * *' --timezone UTC plain -- <the command above>\n",
	} {
		contains(t, got.stdout, part)
	}
	if strings.Contains(got.stdout, "hidden") {
		t.Error("cron doesn't read hidden files")
	}
}

func TestLocalZone(t *testing.T) {
	folder := t.TempDir()
	equal(t, "nothing", localZone(folder), "UTC")
	link := filepath.Join(folder, "localtime")
	_ = os.WriteFile(link, []byte("TZif"), 0o644)
	equal(t, "a copy", localZone(folder), "")
	_ = os.WriteFile(filepath.Join(folder, "timezone"), []byte("Europe/Paris\n"), 0o644)
	equal(t, "a name", localZone(folder), "Europe/Paris")
	_ = os.Remove(link)
	_ = os.Symlink("../usr/share/zoneinfo/America/New_York", link)
	equal(t, "a link", localZone(folder), "America/New_York")
}
