package main

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
	"unicode"
)

const timeout = 2 * time.Second

// client sends pings. Without a usable DSN it only warns.
type client struct {
	origin, key, env string
	http             http.Client
	warned           sync.Once
}

// parseDSN returns the server's origin and the key of https://<key>@<host>/<project>.
func parseDSN(dsn string) (origin, key string, err error) {
	dsn = strings.TrimSpace(dsn)
	if dsn == "" {
		return "", "", errors.New("HOOFBEAT_DSN is not set, so nothing is sent")
	}
	// The parser's own error repeats the address, and with it the key.
	parsed, err := url.Parse(dsn)
	if err != nil || parsed.Host == "" || parsed.User.Username() == "" ||
		(parsed.Scheme != "https" && parsed.Scheme != "http") {
		return "", "", errors.New("HOOFBEAT_DSN is not a valid address, so nothing is sent")
	}
	return parsed.Scheme + "://" + parsed.Host, parsed.User.Username(), nil
}

func newClient(env string) *client {
	return newClientWith("HOOFBEAT_DSN", env)
}

// newClientWith takes the server's address from the variable with that name.
func newClientWith(variable, env string) *client {
	if env == "" {
		env = strings.TrimSpace(os.Getenv("HOOFBEAT_ENV"))
	}
	if env == "" {
		env = "production"
	}
	c := &client{env: env}
	c.http = http.Client{
		Timeout: timeout,
		// A new connection each time: hours can pass between a job's start and its end.
		Transport: &http.Transport{Proxy: http.ProxyFromEnvironment, DisableKeepAlives: true},
		// A redirect can turn a POST into a GET, which loses the output.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	var err error
	if c.origin, c.key, err = parseDSN(os.Getenv(variable)); err != nil {
		c.warn(strings.Replace(err.Error(), "HOOFBEAT_DSN", variable, 1))
	}
	return c
}

// warn prints one line per process.
func (c *client) warn(problem string) {
	c.warned.Do(func() { c.print(problem) })
}

// print leaves out the key.
func (c *client) print(problem string) {
	if c.key != "" {
		problem = strings.ReplaceAll(problem, c.key, "<key>")
	}
	fmt.Fprintln(os.Stderr, "hoofbeat: "+short(problem))
}

// short makes text from elsewhere safe to print on one line.
func short(text string) string {
	line := []rune(strings.Join(strings.Fields(printable(text)), " "))
	return string(line[:min(len(line), 300)])
}

// printable takes out what could control a terminal.
func printable(text string) string {
	return strings.Map(func(r rune) rune {
		if r != '\n' && r != '\t' && !unicode.IsPrint(r) {
			return '?'
		}
		return r
	}, text)
}

// send reports to the server, and tries once more when the server can't be reached or has an error.
func (c *client) send(job string, fields url.Values, output string) {
	c.post("p", job, fields, "text/plain", output)
}

// post sends a body to /<kind>/<key>/<name>.
func (c *client) post(kind, name string, fields url.Values, contentType, body string) {
	if problem, _ := c.deliver(kind, name, fields, contentType, body); problem != "" {
		c.warn(problem)
	}
}

// deliver says what went wrong, and whether the server can take another one.
func (c *client) deliver(kind, name string, fields url.Values, contentType, body string) (problem string, works bool) {
	if c.origin == "" {
		return "", false
	}
	fields.Set("env", c.env)
	address := c.origin + "/" + kind + "/" + url.PathEscape(c.key) + "/" + url.PathEscape(name) + "?" + fields.Encode()
	problem, again := c.try(address, contentType, body)
	if again {
		problem, again = c.try(address, contentType, body)
	}
	return problem, !again && !strings.Contains(problem, "(401)")
}

func (c *client) try(address, contentType, text string) (problem string, again bool) {
	request, err := http.NewRequest("POST", address, strings.NewReader(text))
	if err != nil {
		return "the report can't be sent", false
	}
	request.Header.Set("Content-Type", contentType)
	request.Header.Set("User-Agent", "hoofbeat-cli")
	if contentType == "application/json" && strings.HasPrefix(text, "\x1f\x8b") {
		request.Header.Set("Content-Encoding", "gzip")
	}
	response, err := c.http.Do(request)
	if err != nil {
		// The outer error holds the address, and with it the key.
		var outer *url.Error
		if errors.As(err, &outer) {
			err = outer.Err
		}
		return "the server can't be reached: " + err.Error(), true
	}
	defer response.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(response.Body, 10_000))
	switch status := response.StatusCode; {
	case status >= 500:
		return fmt.Sprintf("the server answered %d: %s", status, body), true
	case status >= 400:
		return fmt.Sprintf("the server refused the report (%d): %s", status, body), false
	case status >= 300:
		return fmt.Sprintf("the server answered %d, a redirect. Put its final address in HOOFBEAT_DSN", status), false
	case strings.Contains(string(body), `"warnings"`):
		return string(body), false
	}
	return "", false
}
