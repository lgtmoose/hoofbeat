package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"

	"go.yaml.in/yaml/v3"
)

// An entry is one job or check of the file. Its fields are those of the API, which judges them.
type entry struct {
	kind   string
	line   int
	fields map[string]any
}

// syncFile is a .hoofbeat.yaml. Only what YAML gets wrong and what the server can't know is a problem.
type syncFile struct {
	path, source string
	entries      []*entry
	problems     []string
	// What came from the environment, and what is printed instead.
	secrets map[string]string
}

var (
	reference   = regexp.MustCompile(`\$\{([^}]*)\}`)
	plainNumber = regexp.MustCompile(`^-?(0|[1-9][0-9]*)(\.[0-9]+)?$`)
)

func readSyncFile(path string) *syncFile {
	file := &syncFile{path: path, secrets: map[string]string{}}
	data, err := os.ReadFile(path)
	if err != nil {
		file.problems = []string{err.Error()}
		return file
	}
	var document yaml.Node
	decoder := yaml.NewDecoder(bytes.NewReader(data))
	if err := decoder.Decode(&document); err != nil && err != io.EOF {
		file.problems = []string{fmt.Sprintf(`%s: %v. Put quotes around a value that starts with a sign such as * or @, or has ": " in it`, path, err)}
		return file
	} else if err == nil && decoder.Decode(&yaml.Node{}) != io.EOF {
		// Otherwise the rest would be left out without a word.
		file.problem(1, "A line with --- starts a second document, and only one is read.")
	}
	for _, root := range document.Content {
		file.pairs(root, file.section)
	}
	if file.source == "" {
		file.problem(1, "This needs a source: a name for this file that no other file uses, such as source: my-repository.")
	}
	if len(file.entries) == 0 {
		file.problem(1, "There are no jobs or checks in this file. If none should be left, pause or delete them on their pages.")
	}
	return file
}

func (f *syncFile) problem(line int, text string, values ...any) {
	f.problems = append(f.problems, fmt.Sprintf("%s:%d: %s", f.path, line, fmt.Sprintf(text, values...)))
}

func (f *syncFile) section(name string, node *yaml.Node) {
	switch {
	case name == "source":
		if source, ok := f.value(node, "").(string); ok {
			f.source = strings.TrimSpace(source)
		}
	case name != "jobs" && name != "checks":
		f.problem(node.Line, "There is no %q here, only source, jobs and checks.", name)
	case node.Kind == yaml.SequenceNode:
		for _, item := range node.Content {
			one := &entry{kind: strings.TrimSuffix(name, "s"), line: item.Line, fields: map[string]any{}}
			f.entries = append(f.entries, one)
			f.pairs(item, func(field string, value *yaml.Node) {
				if field == "source" || field == "dryRun" {
					f.problem(value.Line, "A %s has no %s.", one.kind, field)
				}
				one.fields[field] = f.value(value, field)
			})
		}
	case node.ShortTag() != "!!null":
		f.problem(node.Line, "%s must be a list: each one starts with a -.", name)
	}
}

// pairs reads a mapping. YAML's libraries differ in what they do with a key that is there twice.
func (f *syncFile) pairs(node *yaml.Node, each func(name string, value *yaml.Node)) {
	if node.Kind != yaml.MappingNode || node.Anchor != "" {
		f.problem(node.Line, "There must be lines such as name: value here.")
		return
	}
	seen := map[string]bool{}
	for i := 0; i < len(node.Content); i += 2 {
		key, value := node.Content[i], node.Content[i+1]
		if key.Kind != yaml.ScalarNode || key.ShortTag() != "!!str" {
			f.problem(key.Line, "%q can't be the name of a field.", key.Value)
		} else if seen[key.Value] {
			f.problem(key.Line, "%s is there twice.", key.Value)
		} else {
			seen[key.Value] = true
			each(key.Value, value)
		}
	}
}

// value takes only what everybody reads in the same way. To YAML, 012 is 10, and 2026-01-31 a time.
func (f *syncFile) value(node *yaml.Node, field string) any {
	tag := node.ShortTag()
	switch {
	case node.Kind == yaml.AliasNode || node.Anchor != "":
		f.problem(node.Line, "YAML gives * and & at the start of a value a meaning of their own. Put quotes around it.")
	case node.Kind == yaml.MappingNode:
		values := map[string]any{}
		f.pairs(node, func(name string, value *yaml.Node) { values[name] = f.value(value, field) })
		return values
	case node.Kind == yaml.SequenceNode:
		return []any{} // No field takes a list, and the server says so.
	case tag == "!!str":
		return f.text(node, field)
	case tag == "!!null":
	case (tag == "!!int" || tag == "!!float") && plainNumber.MatchString(node.Value):
		return json.Number(node.Value)
	default:
		f.problem(node.Line, "YAML can read %s in more than one way. Put quotes around text, and write a number such as 12 or 0.5.", node.Value)
	}
	return nil
}

// text fills in ${NAME}, only where neither the server nor sync shows the value again.
func (f *syncFile) text(node *yaml.Node, field string) string {
	start := len(node.Value)
	if query := strings.Index(node.Value, "?"); field == "url" && query >= 0 {
		start = query
	} else if field == "headers" || field == "body" {
		start = 0
	}
	if reference.MatchString(node.Value[:start]) {
		f.problem(node.Line, "${…} works only in the values of headers, in a body, and in a url after its ?.")
	}
	return node.Value[:start] + reference.ReplaceAllStringFunc(node.Value[start:], func(found string) string {
		value := os.Getenv(found[2 : len(found)-1])
		if value == "" {
			f.problem(node.Line, "%s is not set in the environment, or it is empty.", found)
			return ""
		}
		f.secrets[value] = found
		if field == "url" {
			value = url.QueryEscape(value)
			f.secrets[value] = found
		}
		return value
	})
}

// clean takes out what came from the environment, the longest first: one can be the start of another.
func (f *syncFile) clean(text string) string {
	var pairs []string
	for _, value := range slices.SortedFunc(maps.Keys(f.secrets), func(a, b string) int { return len(b) - len(a) }) {
		pairs = append(pairs, value, f.secrets[value])
	}
	return printable(strings.NewReplacer(pairs...).Replace(text))
}
