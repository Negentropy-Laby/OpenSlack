// Package localshadowconfig owns the shared loopback endpoint and journal-root
// rules used by both trusted runner composition and worker injection.
package localshadowconfig

import (
	"fmt"
	"net/url"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

type Options struct {
	WorkspaceRoot  string
	JournalRoot    string
	Endpoint       string
	Routes         []string
	ProtectedRoots []string
}

// ExactLoopbackOrigin validates the single local authority transport boundary
// shared by the runner server and its sealed worker. Only the two canonical
// loopback spellings are accepted; DNS and the rest of 127/8 are intentionally
// outside the contract.
func ExactLoopbackOrigin(value string) (string, error) {
	if value == "" || value != strings.TrimSpace(value) || strings.ContainsAny(value, "\r\n\x00") {
		return "", fmt.Errorf("origin must be an exact loopback HTTP origin")
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.Scheme != "http" || parsed.User != nil || parsed.RawQuery != "" || parsed.ForceQuery || parsed.Fragment != "" || (parsed.Path != "" && parsed.Path != "/") || parsed.Port() == "" {
		return "", fmt.Errorf("origin must be an exact loopback HTTP origin")
	}
	if host := parsed.Hostname(); host != "127.0.0.1" && host != "::1" {
		return "", fmt.Errorf("origin must be an exact loopback HTTP origin")
	}
	if parsed.Path == "/" {
		parsed.Path = ""
	}
	if canonical := parsed.String(); canonical != value {
		return "", fmt.Errorf("origin must be an exact loopback HTTP origin")
	}
	return value, nil
}

var exactClusterServiceOrigin = regexp.MustCompile(
	`^http://([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.svc\.cluster\.local:([1-9][0-9]{0,4})$`,
)

// ExactClusterServiceOrigin accepts only a canonical HTTP origin for one
// literal Service in one literal namespace, with an explicit port. It does not
// decide whether that Service is an allowed destination; role pins and the
// network policy make that decision. IPs, arbitrary suffixes, userinfo, paths,
// trailing dots, escapes, and non-canonical ports never reach URL parsing.
func ExactClusterServiceOrigin(value string) (string, error) {
	match := exactClusterServiceOrigin.FindStringSubmatch(value)
	if match == nil || strings.ContainsAny(value, "\r\n\x00") {
		return "", fmt.Errorf("origin must be an exact cluster Service HTTP origin")
	}
	service, namespace := match[1], match[2]
	if service == "kubernetes" {
		return "", fmt.Errorf("the Kubernetes API Service is not a workflow transport origin")
	}
	port, err := strconv.Atoi(match[3])
	if err != nil || port < 1 || port > 65535 || strconv.Itoa(port) != match[3] {
		return "", fmt.Errorf("cluster Service origin port is invalid")
	}
	canonical := "http://" + service + "." + namespace + ".svc.cluster.local:" + match[3]
	if canonical != value {
		return "", fmt.Errorf("origin must be an exact cluster Service HTTP origin")
	}
	return canonical, nil
}

func Validate(options Options) error {
	parsed, err := url.Parse(options.Endpoint)
	if err != nil || parsed == nil {
		return fmt.Errorf("local shadow endpoint must be an exact loopback HTTP observation URL")
	}
	route := parsed.Path
	if route == "" {
		route = "/"
	}
	exact := parsed.String() == options.Endpoint
	if route == "/" {
		exact = exact || strings.TrimSuffix(parsed.String(), "/") == options.Endpoint
	}
	if parsed.Scheme != "http" || parsed.User != nil || parsed.Port() == "" || parsed.RawPath != "" || !contains(options.Routes, route) || parsed.RawQuery != "" || parsed.ForceQuery || parsed.Fragment != "" || !exact {
		return fmt.Errorf("local shadow endpoint must be an exact loopback HTTP observation URL")
	}
	if host := parsed.Hostname(); host != "127.0.0.1" && host != "::1" {
		return fmt.Errorf("local shadow endpoint must be loopback")
	}
	if options.WorkspaceRoot == "" || !filepath.IsAbs(options.WorkspaceRoot) || filepath.Clean(options.WorkspaceRoot) != options.WorkspaceRoot || options.JournalRoot == "" || !filepath.IsAbs(options.JournalRoot) || filepath.Clean(options.JournalRoot) != options.JournalRoot {
		return fmt.Errorf("local shadow paths must be normalized and absolute")
	}
	localRoot := filepath.Join(options.WorkspaceRoot, ".openslack.local")
	if !strictlyWithin(localRoot, options.JournalRoot) {
		return fmt.Errorf("local shadow journal root must be below workspace .openslack.local")
	}
	for _, protected := range options.ProtectedRoots {
		if protected == "" || !filepath.IsAbs(protected) || filepath.Clean(protected) != protected {
			return fmt.Errorf("local shadow protected root must be normalized and absolute")
		}
		if within(protected, options.JournalRoot) || within(options.JournalRoot, protected) {
			return fmt.Errorf("local shadow journal overlaps protected authority evidence")
		}
	}
	return nil
}

func contains(values []string, candidate string) bool {
	for _, value := range values {
		if value == candidate {
			return true
		}
	}
	return false
}

func strictlyWithin(root, candidate string) bool {
	return candidate != root && within(root, candidate)
}

func within(root, candidate string) bool {
	relative, err := filepath.Rel(root, candidate)
	return err == nil && relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator)) && !filepath.IsAbs(relative)
}
