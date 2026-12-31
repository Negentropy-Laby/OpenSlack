package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"testing"
	"time"

	"github.com/Negentropy-Laby/OpenSlack/services/workflow-control/internal/hostmodulecontrol"
)

func TestNewHTTPServerUsesBoundedHeadersAndSnappedTimeouts(t *testing.T) {
	server := newHTTPServer(hostmodulecontrol.Config{HTTPBind: "127.0.0.1:8086"}, http.NotFoundHandler())
	if server.MaxHeaderBytes != 16*1024 || server.WriteTimeout != 45*time.Second || server.ReadHeaderTimeout != 5*time.Second {
		t.Fatalf("host module HTTP server bounds drifted: %+v", server)
	}
}

func TestServeDrainsInflightRequestBeforeReturning(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	handler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		close(started)
		<-release
		w.WriteHeader(http.StatusNoContent)
	})
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := newHTTPServer(hostmodulecontrol.Config{HTTPBind: listener.Addr().String()}, handler)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- serve(ctx, server, listener, 2*time.Second)
	}()
	response := make(chan *http.Response, 1)
	requestErr := make(chan error, 1)
	go func() {
		result, err := http.Get("http://" + listener.Addr().String())
		if err != nil {
			requestErr <- err
			return
		}
		response <- result
	}()
	<-started
	cancel()
	select {
	case err := <-done:
		t.Fatalf("serve returned before in-flight request drained: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	close(release)
	select {
	case err := <-requestErr:
		t.Fatalf("in-flight request failed: %v", err)
	case result := <-response:
		_, _ = io.Copy(io.Discard, result.Body)
		_ = result.Body.Close()
		if result.StatusCode != http.StatusNoContent {
			t.Fatalf("in-flight status=%d", result.StatusCode)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("in-flight request did not complete")
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("graceful shutdown returned error: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("serve did not return after draining")
	}
}
