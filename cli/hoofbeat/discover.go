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

func say(format string, values ...any) { fmt.Print(printable(fmt.Sprintf(format, values...))) }

func note(problem string) { fmt.Fprintln(os.Stderr, "hoofbeat: "+short(problem)) }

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
	return stdout.String(), err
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
			say("  %s  %s\n", job.name, job.schedule)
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
		show(path+". Change these lines yourself, and set HOOFBEAT_DSN=… above them", string(text), true)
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
			if wrapped.MatchString(job.command) {
				say("    is watched already\n")
				continue
			}
			words := []string{"hoofbeat", "exec"}
			words = append(append(words, scheduleFlags(job.cron, job.zone)...), names.pick(job.name))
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
		run, err := ask("", "systemctl", "show", unit, "-p", "ExecStart")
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

// backups are the crontab before the first change, and as the last change left it.
func backups() (before, after string, err error) {
	folder, err := os.UserConfigDir()
	if err != nil {
		return "", "", err
	}
	folder = filepath.Join(folder, "hoofbeat")
	return filepath.Join(folder, "crontab.before"), filepath.Join(folder, "crontab.after"),
		os.MkdirAll(folder, 0o700)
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
	lines, settings, zone := strings.Split(text, "\n"), []string{}, localZone(etc)
	changed := 0
	for _, job := range jobs {
		if job.watched || len(only) > 0 && !slices.Contains(only, job.name) {
			continue
		}
		if changed == 0 {
			if settings, err = missing(job.vars); err != nil {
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

	before, after, err := backups()
	if err != nil {
		return err
	}
	// After a second change, --undo still goes back to the start.
	if last, err := os.ReadFile(after); err != nil || string(last) != text {
		if err := os.WriteFile(before, []byte(text), 0o600); err != nil {
			return err
		}
	}
	if _, err := ask(strings.Join(append(settings, lines...), "\n"), "crontab", "-"); err != nil {
		return err
	}
	// Some versions add lines of their own.
	if text, err = readCrontab(); err == nil {
		err = os.WriteFile(after, []byte(text), 0o600)
	}
	say("Your crontab is changed. The old one is in %s. To go back: hoofbeat discover --undo\n", before)
	return err
}

// missing returns the lines that a crontab needs above its first job, and prints them.
func missing(vars map[string]string) ([]string, error) {
	var lines []string
	if vars["HOOFBEAT_DSN"] == "" {
		dsn := strings.TrimSpace(os.Getenv("HOOFBEAT_DSN"))
		if dsn == "" {
			return nil, errors.New("first set HOOFBEAT_DSN: cron doesn't read your shell's settings, so --apply writes it into the crontab")
		}
		_, key, err := parseDSN(dsn)
		if err != nil {
			return nil, err
		}
		lines = append(lines, "HOOFBEAT_DSN="+dsn)
		say("+ HOOFBEAT_DSN=%s\n", strings.ReplaceAll(dsn, key, "<key>"))
	}
	if env := strings.Join(strings.Fields(os.Getenv("HOOFBEAT_ENV")), " "); env != "" && vars["HOOFBEAT_ENV"] == "" {
		lines = append(lines, "HOOFBEAT_ENV="+env)
		say("+ HOOFBEAT_ENV=%s\n", env)
	}
	return lines, nil
}

func undoCrontab() error {
	before, after, err := backups()
	if err != nil {
		return err
	}
	old, err := os.ReadFile(before)
	last, err2 := os.ReadFile(after)
	if err != nil || err2 != nil {
		return errors.New("there is no change to undo")
	}
	text, err := readCrontab()
	if err != nil {
		return err
	}
	if text != string(last) {
		return fmt.Errorf("your crontab has changed since then, so it is left alone. The old one is in %s", before)
	}
	if _, err := ask(string(old), "crontab", "-"); err != nil {
		return err
	}
	say("Your crontab is as it was before.\n")
	return os.Remove(after)
}
