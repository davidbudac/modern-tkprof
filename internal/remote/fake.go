package remote

import (
	"context"
	"errors"
	"sync"
)

// ErrNoAnswer is what FakePrompter returns when its script has no answer.
var ErrNoAnswer = errors.New("fake prompter: no answer scripted")

// FakePrompter is a scripted Prompter for tests: it records every prompt
// and answers from Answers (in order), then from ByKind; Err (when set) is
// returned instead of an answer. Set the fields before the first Ask; change
// the script afterwards with SetAnswers, SetErr and SetKind, which hold the
// lock Ask holds (an Ask may run on another goroutine: an askpass bridge's).
type FakePrompter struct {
	Answers []string
	ByKind  map[string]string
	Err     error

	mu    sync.Mutex
	asked []Prompt
}

// Ask implements Prompter.
func (f *FakePrompter) Ask(ctx context.Context, p Prompt) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.asked = append(f.asked, p)
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if f.Err != nil {
		return "", f.Err
	}
	if len(f.Answers) > 0 {
		a := f.Answers[0]
		f.Answers = f.Answers[1:]
		return a, nil
	}
	if a, ok := f.ByKind[p.Kind]; ok {
		return a, nil
	}
	return "", ErrNoAnswer
}

// SetAnswers replaces the answers still to give in order.
func (f *FakePrompter) SetAnswers(a ...string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Answers = a
}

// SetErr sets the error returned instead of an answer (nil: answers again).
func (f *FakePrompter) SetErr(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Err = err
}

// SetKind sets the answer to the prompts of a kind.
func (f *FakePrompter) SetKind(kind, answer string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.ByKind == nil {
		f.ByKind = map[string]string{}
	}
	f.ByKind[kind] = answer
}

// Prompts are the prompts asked so far.
func (f *FakePrompter) Prompts() []Prompt {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]Prompt(nil), f.asked...)
}

// Kinds are the kinds of the prompts asked so far, in order.
func (f *FakePrompter) Kinds() []string {
	var out []string
	for _, p := range f.Prompts() {
		out = append(out, p.Kind)
	}
	return out
}
