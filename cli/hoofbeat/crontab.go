package main

import (
	"cmp"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// cronJob is one line of a crontab that starts a command.
type cronJob struct {
	line int // counted from 0
	// The line is before + command + input: the schedule and user, what the shell runs, and from
	// the first % on, what the command reads.
	before, command, input string
	// schedule is as written. cron is what to send, or empty when it has no fixed times.
	schedule, cron string
	// name is empty when the command doesn't give one away.
	name    string
	watched bool
	// left says why the line is never changed, or is empty.
	left string
	// vars holds the variables set above the line.
	vars map[string]string
}

var (
	cronVariable = regexp.MustCompile(`^\s*["']?([^\s"'=]+)["']?\s*=\s*(.*?)\s*$`)
	cronFields   = `(@\w+|[-\w*,/~?#]+(?:[ \t]+[\w*,/~?#-]+){4})[ \t]+`
	// BSD's cron takes options, such as -q, in front of the command.
	cronOptions = `(?:-[a-z]+[ \t]+)*`
	userLine    = regexp.MustCompile(`^(\s*` + cronFields + cronOptions + `)(\S.*)$`)
	systemLine  = regexp.MustCompile(`^(\s*` + cronFields + `\S+[ \t]+` + cronOptions + `)(\S.*)$`)

	// Lines that this program can read. Any other line that seems to use Hoofbeat is left alone.
	wrapped = regexp.MustCompile(`^(?:\w+=\S*\s+)*(?:'(?:[^']*/)?hoofbeat[\w.-]*'|(?:[^\s'"]*/)?hoofbeat[\w.-]*)\s+exec\s+(.*?)\s--\s`)
	// An address ends in /p/<key>/NAME. A word that starts with a / is a path.
	seems = regexp.MustCompile(`hoofbeat.*\b(?:exec|ping)\b|(?:^|[\s'"])[^\s'"/.~<>]\S*?/p/[^/\s]+/`)
	// The job in such a line: exec … NAME --, ping NAME, or /p/<key>/NAME.
	usedName = regexp.MustCompile(`hoofbeat.*?\bexec\s+(.*?)\s--|hoofbeat.*?\bping\s+((?:'[^']*'|"[^"]*"|[^;&|<>()])*)|(?:^|[\s'"])[^\s'"/.~<>]\S*?/(?:p|ping)/[^/\s]+/([^/\s"'?;&|<>()]+)`)
	option   = regexp.MustCompile(`(?:^|\s)--?(?:no-output|\w+(?:=|\s+)(?:'[^']*'|"[^"]*"|\S+))`)

	cronWords = map[string]string{
		"@hourly": "0 * * * *", "@daily": "0 0 * * *", "@midnight": "0 0 * * *",
		"@weekly": "0 0 * * 0", "@monthly": "0 0 1 * *", "@yearly": "0 0 1 1 *",
		"@annually": "0 0 1 1 *", "@every_minute": "* * * * *",
	}
)

// parseCrontab reads a crontab, with a column for the user in /etc. It also returns the numbers of
// the lines it doesn't understand, counted from 1.
func parseCrontab(text string, hasUser bool, names namer) (jobs []cronJob, unknown []int) {
	pattern := userLine
	if hasUser {
		pattern = systemLine
	}
	vars := map[string]string{}
	for number, line := range strings.Split(text, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || trimmed[0] == '#' {
			continue
		}
		if found := cronVariable.FindStringSubmatch(line); found != nil {
			next := map[string]string{found[1]: unquote(found[2])}
			for name, value := range vars {
				if name != found[1] {
					next[name] = value
				}
			}
			vars = next
			continue
		}
		found := pattern.FindStringSubmatch(line)
		if found == nil {
			unknown = append(unknown, number+1)
			continue
		}
		job := cronJob{line: number, before: found[1], schedule: found[2], vars: vars}
		job.command, job.input = splitInput(found[3])
		job.cron = strings.Join(strings.Fields(strings.TrimPrefix(job.schedule, "-")), " ")
		if job.schedule[0] == '@' {
			job.cron = cronWords[strings.ToLower(job.schedule)]
		}
		// A random time is unknown.
		if strings.Contains(job.cron, "~") || needsBothDays(job.cron) {
			job.cron = ""
		}
		if job.name = watchedAs(job.command); job.name != "" {
			job.watched = true
			names[job.name] = true
		} else if seems.MatchString(job.command) {
			job.left = "is left alone, because it seems to use Hoofbeat already"
			for _, match := range usedName.FindAllStringSubmatch(job.command, -1) {
				words := strings.Fields(option.ReplaceAllString(match[1]+match[2]+match[3], ""))
				names[strings.Trim(append(words, "")[0], `"';`)] = true
			}
		}
		jobs = append(jobs, job)
	}
	for i := range jobs {
		if jobs[i].watched || jobs[i].left != "" {
			continue
		}
		if jobs[i].name = names.unique(pick(jobs[i].command)); jobs[i].name == "" {
			jobs[i].left = "needs a name. Put it in place of NAME"
		}
	}
	return jobs, unknown
}

// watchedAs returns the job's name when the command runs under hoofbeat exec already.
func watchedAs(command string) string {
	match := wrapped.FindStringSubmatch(command)
	if match == nil {
		return ""
	}
	name := strings.TrimSpace(option.ReplaceAllString(match[1], ""))
	if bare := unquote(name); bare != name {
		return bare
	}
	if strings.ContainsAny(name, " \t") {
		return ""
	}
	return name
}

func unquote(text string) string {
	if len(text) > 1 && (text[0] == '"' || text[0] == '\'') && text[len(text)-1] == text[0] {
		return text[1 : len(text)-1]
	}
	return text
}

// splitInput cuts at the first % without a \ in front, where cron ends the command.
func splitInput(text string) (command, input string) {
	for i := 0; i < len(text); i++ {
		if text[i] == '\\' {
			i++
		} else if text[i] == '%' {
			return text[:i], text[i:]
		}
	}
	return text, ""
}

// wrap returns the line that also reports the job. zone is the timezone that cron uses.
func (j cronJob) wrap(program, zone string) string {
	shell := j.vars["SHELL"]
	if shell == "" {
		shell = "/bin/sh"
	}
	if own := j.vars["CRON_TZ"]; own != "" {
		zone = own
	}
	words := append([]string{program, "exec"}, scheduleFlags(j.cron, zone)...)
	// On this line only: a variable above it would move other jobs to this environment.
	if env := strings.TrimSpace(os.Getenv("HOOFBEAT_ENV")); env != "" && j.vars["HOOFBEAT_ENV"] == "" {
		words = append(words, "--env", env)
	}
	words = append(words, cmp.Or(j.name, "NAME"), "--", shell, "-c")
	for i, word := range words {
		words[i] = strings.ReplaceAll(quote(word), "%", `\%`)
	}
	// Quotes don't change what cron does with % and \, so the command stays as it is written.
	return j.before + strings.Join(words, " ") + " " + alwaysQuote(j.command) + j.input
}

// scheduleFlags leaves the schedule out when the timezone isn't known: a job that seems late at
// the wrong time is worse than one that is only watched for failures.
func scheduleFlags(cron, zone string) []string {
	if cron == "" || zone == "" {
		return nil
	}
	return []string{"--schedule", cron, "--timezone", zone}
}

var plainWord = regexp.MustCompile(`^[\w@+:,./-]+$`)

func quote(word string) string {
	if plainWord.MatchString(word) {
		return word
	}
	return alwaysQuote(word)
}

func alwaysQuote(text string) string {
	return "'" + strings.ReplaceAll(text, "'", `'\''`) + "'"
}

// namer holds the names in use, because two jobs with one name would count as one.
type namer map[string]bool

// needsBothDays is for two rules for the day: with a * in front of one, cron needs both to match,
// and Hoofbeat either.
func needsBothDays(cron string) bool {
	parts := strings.Fields(cron + " * * * * *")
	day, weekday := parts[2], parts[4]
	return day != "*" && weekday != "*" && (day[0] == '*' || weekday[0] == '*')
}

var (
	// cd /app && …, test -x /usr/sbin/anacron || …
	leading = regexp.MustCompile(`^(?:[\s({]*(?:\[|test|cd)\s[^&|;]*(?:\|\||&&|;))+`)
	between = regexp.MustCompile(`[\s"'()<>|&;]+`)
	// Their options, and the file or time in front of the command
	limits  = regexp.MustCompile(`\b(?:flock|timeout)(?:\s+-(?:[wEsk]\s+)?\S+)*\s+\S+`)
	syntax  = regexp.MustCompile(`^(?:if|for|while|until|case|test|set|export|source|eval|cd|true)$`)
	number  = regexp.MustCompile(`^[\d.]+[smhd]?$`)
	ending  = regexp.MustCompile(`\.(?:sh|bash|py|js|mjs|ts|rb|pl|php|jar|exe)$`)
	unnamed = regexp.MustCompile(`[^\w.-]+`)
	runners = regexp.MustCompile(`^(?:sudo|env|nice|ionice|nohup|timeout|flock|chronic|setsid|exec|time|run-parts|sh|bash|zsh|dash|php|node|ruby|perl|python[\d.]*)$`)
)

// pick makes a name from the first word of a command that says what it does, if there is one.
func pick(command string) string {
	command = limits.ReplaceAllString(leading.ReplaceAllString(command, ""), "")
	for _, word := range between.Split(command, -1) {
		base := strings.Trim(unnamed.ReplaceAllString(word[strings.LastIndex(word, "/")+1:], "-"), "-.")
		if syntax.MatchString(word) {
			break
		}
		if word == "" || word[0] == '-' || strings.Contains(word, "=") || base == "" ||
			number.MatchString(base) || runners.MatchString(base) {
			continue
		}
		return ending.ReplaceAllString(base, "")
	}
	return ""
}

func (n namer) unique(name string) string {
	if name == "" {
		return ""
	}
	unique := name
	for i := 2; n[unique]; i++ {
		unique = fmt.Sprintf("%s-%d", name, i)
	}
	n[unique] = true
	return unique
}

// localZone is the machine's timezone, which cron uses, or empty when it can't be told.
func localZone(etc string) string {
	link, err := os.Readlink(filepath.Join(etc, "localtime"))
	if _, zone, ok := strings.Cut(link, "zoneinfo/"); ok {
		return zone
	}
	if text, err := os.ReadFile(filepath.Join(etc, "timezone")); err == nil {
		return strings.TrimSpace(string(text))
	}
	if errors.Is(err, fs.ErrNotExist) {
		return "UTC"
	}
	return ""
}
