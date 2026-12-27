// Command hoofbeat reports jobs to a Hoofbeat server. It must never get in a job's way: whatever
// happens to the report, the command runs and its exit code is passed on.
package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"runtime/debug"
	"slices"
	"strings"
)

// version is set while building: -ldflags "-X main.version=1.2.3"
var version = ""

const help = `Hoofbeat tells you when a job didn't run, ran too long or failed.

  hoofbeat exec [options] <job> -- <command…>   Run a command and report how it went
  hoofbeat ping <job> [state] [options]         Send one signal by hand
  hoofbeat discover [--apply [job…] | --undo]   Find this machine's scheduled jobs
  hoofbeat sync [--check] [--file <path>]       Set up the jobs and checks of .hoofbeat.yaml
  hoofbeat import <tool> [-o <path>]            Write that file from the monitors of another tool
  hoofbeat deploy [release] [options]           Say what was deployed, with its commits
  hoofbeat sourcemaps <folder> [options]        Send source maps, to read minified errors
  hoofbeat version

Options of exec and ping:
  --schedule  "0 2 * * *" or "every 5 minutes": when the job should start
  --timezone  The schedule's timezone, such as America/New_York. Otherwise UTC
  --grace     Seconds a run may start late (300)
  --limit     Seconds a run may take (a day)
  --failures  Bad results in a row before you hear about it (1)
  --env       The environment. Otherwise HOOFBEAT_ENV, or production

Only exec:
  --no-output Don't send what the command prints. It then writes straight to the terminal or file

Only ping:
  --message   Text to keep with the signal
  --run       An ID that a run's start and end share
  The state is run, ok (when left out), fail, log, or an exit code: hoofbeat ping backup $?

Only deploy, which also takes --env:
  --service   Which part of the project was deployed, if there are several
  --url       Where to read about the deploy. In GitHub Actions, that is the run
  The release is HOOFBEAT_RELEASE when left out, or else the commit that is checked out.

Only sourcemaps:
  --release   What your code gives as its release. Otherwise as for deploy
  --delete    Delete all source maps in the folder afterwards, so that they don't get onto the site

Discover changes nothing by itself. With --apply it wraps the lines of your own crontab, or only
the jobs you name, and saves a copy. --undo takes back the last change, and then the one before.

Sync makes the server match the file, and pauses what was taken out of it. It also needs the
server's token in HOOFBEAT_TOKEN. --check changes nothing, and exits with 1 when something differs.
Errors exit with 2. --pause-all is needed when nothing that the server has is in the file any more.

Import reads cronitor, healthchecks, uptimerobot or sentry and prints a file for sync. It changes
nothing there or in Hoofbeat, and says what isn't carried over. The key comes from CRONITOR_API_KEY,
HEALTHCHECKS_API_KEY, UPTIMEROBOT_API_KEY or SENTRY_AUTH_TOKEN. A read-only one is enough.
  -o          Write to this new file instead
  --url       The address of your own Healthchecks or Sentry
  --org       Sentry only, and needed: the organization, as in its addresses
  --file      Cronitor only: read the YAML that it exported, without a key
  --source    The name for the file's source (imported-from-<tool>)

Set HOOFBEAT_DSN to the address from Hoofbeat's Projects page, and for deploy and sourcemaps HOOFBEAT_DEPLOY_DSN
to the one from its Releases page, which is a secret. If it is missing or Hoofbeat is
down, exec still runs the command and exits with its code, and ping and deploy exit with 0. All
print a warning. Wrong usage exits with 2.
`

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	if len(args) == 0 {
		return misuse("Say what to do.")
	}
	switch args[0] {
	case "exec":
		return runExec(args[1:])
	case "ping":
		return runPing(args[1:])
	case "deploy":
		return runDeploy(args[1:])
	case "sourcemaps":
		return runSourcemaps(args[1:])
	case "discover":
		return runDiscover(args[1:])
	case "sync":
		return runSync(args[1:])
	case "import":
		return runImport(args[1:])
	case "version", "--version", "-v":
		fmt.Println(currentVersion())
		return 0
	case "help", "--help", "-h":
		fmt.Print(help)
		return 0
	}
	return misuse(fmt.Sprintf("There is no command %q.", args[0]))
}

func currentVersion() string {
	if version != "" {
		return version
	}
	// `go install` records it.
	if info, ok := debug.ReadBuildInfo(); ok && info.Main.Version != "" {
		return info.Main.Version
	}
	return "unknown"
}

func misuse(problem string) int {
	fmt.Fprintf(os.Stderr, "hoofbeat: %s See: hoofbeat help\n", problem)
	return 2
}

// jobFlags are the options that are sent as they are given.
func jobFlags(name string) *flag.FlagSet {
	flags := flag.NewFlagSet(name, flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	for _, name := range []string{"schedule", "timezone", "env"} {
		flags.String(name, "", "")
	}
	for _, name := range []string{"grace", "limit", "failures"} {
		flags.Uint(name, 0, "")
	}
	return flags
}

// parse reads options before, between and after the other words, and returns those words. When it
// isn't ok, the program ends with the code.
func parse(flags *flag.FlagSet, args []string) (words []string, code int, ok bool) {
	for {
		err := flags.Parse(args)
		if errors.Is(err, flag.ErrHelp) {
			fmt.Print(help)
			return nil, 0, false
		}
		if err != nil {
			return nil, misuse(err.Error() + "."), false
		}
		if flags.NArg() == 0 {
			return words, 0, true
		}
		words = append(words, flags.Arg(0))
		args = flags.Args()[1:]
	}
}

// given returns the options that were used, as fields of a ping.
func given(flags *flag.FlagSet, not ...string) url.Values {
	fields := url.Values{}
	flags.Visit(func(f *flag.Flag) {
		if !slices.Contains(not, f.Name) {
			fields.Set(f.Name, f.Value.String())
		}
	})
	return fields
}

func runPing(args []string) int {
	flags := jobFlags("ping")
	message := flags.String("message", "", "")
	flags.String("run", "", "")
	words, code, ok := parse(flags, args)
	if !ok {
		return code
	}
	if len(words) < 1 || len(words) > 2 || strings.TrimSpace(words[0]) == "" {
		return misuse("Use: hoofbeat ping <job> [state].")
	}
	fields := given(flags, "message")
	fields.Set("state", append(words, "ok")[1])
	newClient(fields.Get("env")).send(words[0], fields, *message)
	return 0
}
