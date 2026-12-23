//go:build !(linux || darwin || freebsd)

package main

import "os"

var moreSignals []os.Signal

func inForeground() bool { return false }

func dieLike(*os.ProcessState) {}
