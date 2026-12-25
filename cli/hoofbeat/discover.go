package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

// etc is where the system's crontabs are.
var etc = "/etc"

func runDiscover(args []string) int {
	flags := flag.NewFlagSet("discover", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	apply := flags.Bool("apply", false, "")
	undo := flags.Bool("undo", false, "")
	only, code, ok := parse(flags, args)
	if !ok {
		return code
	}
	if *apply && *undo || len(only) > 0 && !*apply {
		return misuse("Use: hoofbeat discover [--apply [job…] | --undo].")
	}
	learnKeys("HOOFBEAT_DSN=" + os.Getenv("HOOFBEAT_DSN"))
	defer func() { fmt.Print(printable(mask(shown.String()))) }()
	var err error
	switch {
	case *undo:
		err = undoCrontab()
	case *apply:
		err = applyCrontab(only)
	default:
		list()
	}
	if err != nil {
		note(err.Error())
		return 1
	}
	return 0
}

// shown is printed at the end, when all keys to hide are known.
var shown strings.Builder

func say(format string, values ...any) { fmt.Fprintf(&shown, format, values...) }

func note(problem string) { fmt.Fprintln(os.Stderr, "hoofbeat: "+short(mask(problem))) }

var (
	pingKey = regexp.MustCompile(`((?:/(?:p|ping)|hc-ping\.com)/)(?:[^/\s'"?#]+(/)|[\w-]{16,})|hoof_\w{30,}`)
	dsnKey  = regexp.MustCompile(`HOOFBEAT_(?:DEPLOY_)?DSN(?:\s+|\S){0,50}?://([^/\s"'@:]{8,})[^/\s"'@]*@`)
	urlUser = regexp.MustCompile(`(\w://)[^/\s'"]+@`)
)

// keys are those of each HOOFBEAT_DSN that was read.
var keys []string

func learnKeys(text string) string {
	for _, match := range dsnKey.FindAllStringSubmatch(text, -1) {
		keys = append(keys, match[1])
	}
	return text
}

// mask hides the keys of Hoofbeat and similar services, and what is in front of the @ in addresses.
func mask(text string) string {
	for _, key := range keys {
		text = strings.ReplaceAll(text, key, "<key>")
	}
	return pingKey.ReplaceAllString(urlUser.ReplaceAllString(text, "$1<key>@"), "$1<key>$2")
}

// ask runs another program and returns what it prints, or the first line of its complaint.
func ask(input string, command ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	var stdout, stderr bytes.Buffer
	child := exec.CommandContext(ctx, command[0], command[1:]...)
	child.Env = append(os.Environ(), "LC_ALL=C")
	child.Stdin, child.Stdout, child.Stderr = strings.NewReader(input), &stdout, &stderr
	child.WaitDelay = time.Second
	err := child.Run()
	if err != nil {
		complaint, _, _ := strings.Cut(strings.TrimSpace(stderr.String()), "\n")
		err = fmt.Errorf("%s: %s (%w)", command[0], complaint, err)
	}
	return learnKeys(stdout.String()), err
}

func has(program string) bool {
	_, err := exec.LookPath(program)
	return err == nil
}

// readCrontab returns the user's crontab, which is empty when there is none.
func readCrontab() (string, error) {
	text, err := ask("", "crontab", "-l")
	if err != nil && strings.Contains(err.Error(), "no crontab for") {
		return "", nil
	}
	return text, err
}

// self is the path to write into a crontab, because cron looks in few folders. A link stays a
// link: what it points to can be gone after an update.
func self() string {
	if path, err := exec.LookPath(os.Args[0]); err == nil {
		if path, err = filepath.Abs(path); err == nil {
			return path
		}
	}
	path, _ := os.Executable()
	return path
}

func list() {
	names, zone, found := namer{}, localZone(etc), false
	if zone == "" {
		note("this machine's timezone isn't known, so schedules are left out")
	}
	show := func(title, text string, hasUser bool) {
		jobs, unknown := parseCrontab(text, hasUser, names)
		if len(jobs)+len(unknown) == 0 {
			return
		}
		found = true
		say("%s\n", title)
		for _, job := range jobs {
			if job.watched {
				say("  %s  %s  is watched already\n", job.name, job.schedule)
				continue
			}
			if job.name == "" {
				say("  Line %d %s\n", job.line+1, job.left)
			} else {
				say("  %s  %s\n", job.name, job.schedule)
			}
			if seems.MatchString(job.command) {
				say("    %s%s%s\n", job.before, job.command, job.input)
				continue
			}
			say("    - %s%s%s\n    + %s\n", job.before, job.command, job.input, job.wrap(self(), zone))
		}
		for _, line := range unknown {
			say("  Line %d isn't understood\n", line)
		}
		say("\n")
	}
	if has("crontab") {
		text, err := readCrontab()
		if err != nil {
			note(err.Error())
		}
		show("Your crontab. To make these changes: hoofbeat discover --apply", text, false)
	}
	system, _ := filepath.Glob(filepath.Join(etc, "cron.d", "*"))
	for _, path := range append([]string{filepath.Join(etc, "crontab")}, system...) {
		text, err := os.ReadFile(path)
		if name := filepath.Base(path); name[0] == '.' || strings.HasSuffix(name, "~") || errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			note(err.Error())
		}
		show(path+". Change these lines yourself, and set HOOFBEAT_DSN=… above them", learnKeys(string(text)), true)
	}
	for _, source := range []struct {
		program, title string
		jobs           func() ([]outside, error)
	}{
		{"systemctl", "systemd timers. Change the service's ExecStart, and set HOOFBEAT_DSN in its Environment", timers},
		{"kubectl", "Kubernetes CronJobs. Add hoofbeat to the image, and HOOFBEAT_DSN to the environment", cronJobs},
	} {
		if !has(source.program) {
			continue
		}
		jobs, err := source.jobs()
		if err != nil {
			note(err.Error())
		}
		if len(jobs) > 0 {
			found = true
			say("%s\n", source.title)
		}
		for _, job := range jobs {
			say("  %s  %s\n    - %s\n", job.where, job.schedule, job.command)
			if watchedAs(job.command) != "" {
				say("    is watched already\n")
				continue
			}
			if seems.MatchString(job.command) {
				say("    is left alone, because it seems to use Hoofbeat already\n")
				continue
			}
			words := []string{"hoofbeat", "exec"}
			words = append(append(words, scheduleFlags(job.cron, job.zone)...), names.unique(job.name))
			for i, word := range words {
				words[i] = quote(word)
			}
			say("    + %s -- <the command above>\n", strings.Join(words, " "))
		}
	}
	if !found {
		say("No scheduled jobs found here.\n")
	}
}

// outside is a job that something other than cron starts.
type outside struct{ where, schedule, command, name, cron, zone string }

var (
	timerTimes = regexp.MustCompile(`\{ (.*?) ;`)
	timerRuns  = regexp.MustCompile(`argv\[\]=(.*?) ; ignore_errors=`)
)

// timers lists systemd's timers. Their schedules aren't cron expressions, so they are only shown.
func timers() (jobs []outside, err error) {
	text, err := ask("", "systemctl", "show", "*.timer", "--all", "-p", "Id,Unit,TimersCalendar,TimersMonotonic")
	if err != nil {
		return nil, err
	}
	for block := range strings.SplitSeq(text, "\n\n") {
		var timer, unit string
		var times, commands []string
		for line := range strings.Lines(block) {
			name, value, _ := strings.Cut(strings.TrimSpace(line), "=")
			if name == "Id" {
				timer = value
			} else if name == "Unit" {
				unit = value
			} else if match := timerTimes.FindStringSubmatch(value); match != nil {
				times = append(times, match[1])
			}
		}
		if unit == "" {
			continue
		}
		run, err := ask("", "systemctl", "show", unit, "-p", "ExecStart,Environment")
		if err != nil {
			return jobs, err
		}
		for _, match := range timerRuns.FindAllStringSubmatch(run, -1) {
			commands = append(commands, match[1])
		}
		jobs = append(jobs, outside{
			where: timer, schedule: strings.Join(times, ", "), command: strings.Join(commands, "; "),
			name: strings.TrimSuffix(unit, ".service"),
		})
	}
	return jobs, nil
}

// cronJobs lists Kubernetes' CronJobs.
func cronJobs() (jobs []outside, err error) {
	get := []string{"kubectl", "get", "cronjobs", "--request-timeout=5s", "-o", "json"}
	text, err := ask("", append(get, "--all-namespaces")...)
	if err != nil { // Not everybody may see all namespaces.
		text, err = ask("", get...)
	}
	if err != nil {
		return nil, err
	}
	type pod struct {
		Spec struct {
			Containers []struct{ Command, Args []string }
		}
	}
	type template struct{ Spec struct{ Template pod } }
	var found struct {
		Items []struct {
			Metadata struct{ Name, Namespace string }
			Spec     struct {
				Schedule, TimeZone string
				JobTemplate        template
			}
		}
	}
	if err := json.Unmarshal([]byte(text), &found); err != nil {
		return nil, errors.New("kubectl's answer isn't understood")
	}
	for _, item := range found.Items {
		job := outside{
			where: item.Metadata.Namespace + "/" + item.Metadata.Name, name: item.Metadata.Name,
			schedule: strings.TrimSpace(item.Spec.Schedule + " " + item.Spec.TimeZone),
			cron:     item.Spec.Schedule, zone: item.Spec.TimeZone,
		}
		if word, ok := cronWords[job.cron]; ok {
			job.cron = word
		}
		if job.zone == "" {
			job.zone = "UTC" // What nearly every cluster runs in.
		}
		for _, container := range item.Spec.JobTemplate.Spec.Template.Spec.Containers {
			if len(container.Command) == 0 {
				container.Command = []string{"<the image's ENTRYPOINT>"}
			}
			job.command = strings.Join(append(container.Command, container.Args...), " ")
			jobs = append(jobs, job)
		}
	}
	return jobs, nil
}

// backups is the folder of the copies that each change leaves: crontab-<date>.before, and .after
// once the change is made. They are never overwritten.
func backups() (string, error) {
	folder, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	folder = filepath.Join(folder, "hoofbeat")
	return folder, os.MkdirAll(folder, 0o700)
}

func applyCrontab(only []string) error {
	text, err := readCrontab()
	if err != nil {
		return err
	}
	jobs, _ := parseCrontab(text, false, namer{})
	for _, name := range only {
		if !slices.ContainsFunc(jobs, func(job cronJob) bool { return job.name == name }) {
			return fmt.Errorf("your crontab has no job %q", name)
		}
	}
	lines, zone := strings.Split(text, "\n"), localZone(etc)
	changed, dsn := 0, ""
	for _, job := range jobs {
		if job.watched || len(only) > 0 && !slices.Contains(only, job.name) {
			continue
		}
		if job.left != "" {
			say("Line %d %s\n", job.line+1, job.left)
			continue
		}
		if changed == 0 {
			if dsn, err = missingDSN(job.vars); err != nil {
				return err
			}
		}
		changed++
		say("- %s\n", lines[job.line])
		lines[job.line] = job.wrap(self(), zone)
		say("+ %s\n", lines[job.line])
	}
	if changed == 0 {
		say("Nothing to change.\n")
		return nil
	}

	folder, err := backups()
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(folder, "crontab-"+time.Now().Format("2006-01-02T15-04-05.000")+"-*.before")
	if err != nil {
		return err
	}
	_, err = file.WriteString(text)
	if err = errors.Join(err, file.Close()); err != nil {
		return err
	}
	text = dsn + strings.Join(lines, "\n")
	if _, err := ask(text, "crontab", "-"); err != nil {
		return err
	}
	// Some versions add lines of their own.
	if installed, err := readCrontab(); err == nil {
		text = installed
	}
	say("Your crontab is changed. The old one is in %s. To go back: hoofbeat discover --undo\n", file.Name())
	return os.WriteFile(strings.TrimSuffix(file.Name(), ".before")+".after", []byte(text), 0o600)
}

// missingDSN returns the line that a crontab needs above its first job, and prints it.
func missingDSN(vars map[string]string) (string, error) {
	if vars["HOOFBEAT_DSN"] != "" {
		return "", nil
	}
	dsn := strings.TrimSpace(os.Getenv("HOOFBEAT_DSN"))
	if dsn == "" {
		return "", errors.New("first set HOOFBEAT_DSN: cron doesn't read your shell's settings, so --apply writes it into the crontab")
	}
	_, _, err := parseDSN(dsn)
	if err == nil {
		say("+ HOOFBEAT_DSN=%s\n", dsn)
	}
	return "HOOFBEAT_DSN=" + dsn + "\n", err
}

// undoCrontab takes back the change that led to the crontab as it is now. Used again, it takes
// back the change before that.
func undoCrontab() error {
	folder, err := backups()
	if err != nil {
		return err
	}
	text, err := readCrontab()
	if err != nil {
		return err
	}
	changes, _ := filepath.Glob(filepath.Join(folder, "crontab-*.after"))
	for _, after := range slices.Backward(changes) {
		if left, err := os.ReadFile(after); err != nil || string(left) != text {
			continue
		}
		before := strings.TrimSuffix(after, ".after") + ".before"
		old, err := os.ReadFile(before)
		if err != nil {
			return err
		}
		if _, err := ask(string(old), "crontab", "-"); err != nil {
			return err
		}
		say("Your crontab is again as it was before the change of %s. That is %s\n",
			strings.TrimPrefix(filepath.Base(after), "crontab-")[:len("2006-01-02T15-04-05")], before)
		return nil
	}
	if len(changes) == 0 {
		return errors.New("there is no change to undo")
	}
	return fmt.Errorf("your crontab isn't as the last change left it, so it is left alone. Older ones are in %s", folder)
}
