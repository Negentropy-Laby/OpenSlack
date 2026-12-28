package authorityapp

import (
	"context"
	"net"
	"strings"
	"testing"
	"time"
)

func TestRunRevalidatesTheConfiguredBindAndDefaultsToLoopback(t *testing.T) {
	service, err := New(Options{BuildSHA: strings.Repeat("a", 64)})
	if err != nil {
		t.Fatal(err)
	}
	if err := service.Run(context.Background(), "0.0.0.0:0", time.Second); err == nil || !strings.Contains(err.Error(), "network bind") {
		t.Fatalf("default authority accepted a non-loopback bind: %v", err)
	}
	if _, err := New(Options{BuildSHA: strings.Repeat("a", 64), NetworkMode: "public"}); err == nil {
		t.Fatal("authority accepted an unknown network mode")
	}
	internal, err := New(Options{BuildSHA: strings.Repeat("a", 64), NetworkMode: "internal"})
	if err != nil {
		t.Fatal(err)
	}
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := probe.Addr().String()
	if err := probe.Close(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := internal.Run(ctx, address, time.Second); err != nil {
		t.Fatalf("internal authority could not bind a private loopback listener: %v", err)
	}
}
