package hoofbeat

import (
	"sync"
	"testing"
)

// The first call reads the settings itself, but must never replace those of an Init at the same time.
func TestInitWins(t *testing.T) {
	t.Setenv("HOOFBEAT_DSN", "http://key@localhost:1/1")
	for i := 0; i < 20_000; i++ {
		mu.Lock()
		current = nil
		mu.Unlock()
		begin := make(chan struct{})
		var group sync.WaitGroup
		group.Add(2)
		go func() { defer group.Done(); <-begin; ready() }()
		go func() { defer group.Done(); <-begin; Init(Options{Env: "explicit"}) }()
		close(begin)
		group.Wait()
		if got := ready().env; got != "explicit" {
			t.Fatalf("round %d: the automatic settings won: %s", i, got)
		}
	}
}
