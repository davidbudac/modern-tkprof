package main

import (
	"context"
	"os"
	"os/signal"
	"sync"
	"syscall"

	"github.com/davidbudac/modern-tkprof/internal/unpack"
)

// The temporary files of a command (the spill, unpacked archives) go when it
// ends, also when it is told to stop, while the trace is still being read or
// served.
var cleanup struct {
	sync.Mutex
	fns []func()
}

// atEnd runs fn when the command ends or on SIGINT, SIGTERM, SIGHUP.
func atEnd(fn func()) {
	cleanup.Lock()
	defer cleanup.Unlock()
	if len(cleanup.fns) == 0 {
		ch := make(chan os.Signal, 1)
		signal.Notify(ch, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
		go func() {
			<-ch
			cleanUp()
			os.Exit(130)
		}()
	}
	cleanup.fns = append(cleanup.fns, fn)
}

// cleanUp runs what atEnd was given, the last first; once.
func cleanUp() {
	cleanup.Lock()
	defer cleanup.Unlock()
	for i := len(cleanup.fns) - 1; i >= 0; i-- {
		cleanup.fns[i]()
	}
	cleanup.fns = nil
}

// unpackInputs is unpack.Inputs for a command: the unpacked files stay until
// it ends. Told to stop while it unpacks, it removes what it wrote.
func unpackInputs(files []string) (*unpack.Set, error) {
	packed, err := unpack.Needed(files)
	if err != nil {
		return nil, err
	}
	var set *unpack.Set
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	if packed {
		atEnd(func() {
			cancel()
			<-done
			set.Close()
		})
	}
	set, err = unpack.Inputs(ctx, "", files, nil)
	close(done)
	cancel()
	return set, err
}
