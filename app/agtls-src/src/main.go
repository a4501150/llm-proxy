package main

// ag-tls: local TLS-shaping relay for the Antigravity (cloudcode-pa) channel.
//
// The official client that talks to cloudcode-pa is a Go binary
// (language_server / agy CLI), so requests re-originated by this relay
// present the same TLS client class as the official client — Go crypto/tls
// plus HTTP/2 negotiated via ALPN. This is why the relay is NOT a CONNECT
// proxy: with CONNECT the caller's own TLS stack still terminates the
// upstream connection and the relay would change nothing.
//
// Protocol: the client sends any request to the relay carrying
//
//	X-Target-Url:     full https URL of the upstream request (required)
//	X-Upstream-Proxy: optional egress proxy for this request (e.g. a
//	                  per-account residential proxy)
//
// Both headers are stripped; the method, remaining headers and body are
// forwarded verbatim, and the upstream response is streamed back chunk by
// chunk (SSE-safe). On start the relay prints "AGTLS_READY <port>" on stdout
// and serves until its stdin closes or the process is killed.

import (
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

// Headers that describe this hop, not the upstream one.
var stripRequest = []string{
	"X-Target-Url",
	"X-Upstream-Proxy",
	"Host",
	"Connection",
	"Keep-Alive",
	"Proxy-Authenticate",
	"Proxy-Authorization",
	"Te",
	"Trailer",
	"Transfer-Encoding",
	"Upgrade",
	// Let Go's transport own content encoding: forwarding a caller-set
	// Accept-Encoding makes Go pass the compressed body through untouched,
	// which breaks streaming consumers that expect plain bytes.
	"Accept-Encoding",
}

var stripResponse = []string{
	"Connection",
	"Keep-Alive",
	"Proxy-Authenticate",
	"Proxy-Authorization",
	"Te",
	"Trailer",
	"Transfer-Encoding",
	"Upgrade",
}

func strip(h http.Header, names []string) {
	for _, n := range names {
		h.Del(n)
	}
	// Per-connection headers named via Connection must not be forwarded.
	if c := h.Get("Connection"); c != "" {
		for _, tok := range strings.Split(c, ",") {
			h.Del(strings.TrimSpace(tok))
		}
	}
}

var (
	clientMu    sync.Mutex
	clientCache = map[string]*http.Client{}
)

// Transport matching the official Go clients: HTTP/2 via ALPN, generous
// timeouts for long SSE bodies, no response-header stall tolerance.
func newTransport(proxyURL *url.URL) *http.Transport {
	t := &http.Transport{
		ForceAttemptHTTP2:     true,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 120 * time.Second,
		IdleConnTimeout:       90 * time.Second,
	}
	if proxyURL != nil {
		t.Proxy = http.ProxyURL(proxyURL)
	}
	return t
}

func clientFor(proxyRaw string) (*http.Client, error) {
	clientMu.Lock()
	defer clientMu.Unlock()
	if c, ok := clientCache[proxyRaw]; ok {
		return c, nil
	}
	var proxyURL *url.URL
	if proxyRaw != "" {
		u, err := url.Parse(proxyRaw)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https" && u.Scheme != "socks5" && u.Scheme != "socks5h") {
			return nil, fmt.Errorf("invalid X-Upstream-Proxy %q", proxyRaw)
		}
		proxyURL = u
	}
	c := &http.Client{
		Transport: newTransport(proxyURL),
		// No overall timeout: SSE streams legitimately outlive any budget.
		Timeout: 0,
	}
	clientCache[proxyRaw] = c
	return c, nil
}

func relay(w http.ResponseWriter, r *http.Request) {
	targetRaw := r.Header.Get("X-Target-Url")
	if targetRaw == "" {
		http.Error(w, "missing X-Target-Url", http.StatusBadRequest)
		return
	}
	target, err := url.Parse(targetRaw)
	if err != nil || target.Scheme != "https" || target.Host == "" {
		http.Error(w, "X-Target-Url must be a valid https URL", http.StatusBadRequest)
		return
	}

	client, err := clientFor(r.Header.Get("X-Upstream-Proxy"))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	outReq := r.Clone(r.Context())
	outReq.URL = target
	outReq.Host = target.Host
	outReq.RequestURI = "" // client requests must not carry a RequestURI
	strip(outReq.Header, stripRequest)

	resp, err := client.Do(outReq)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()

	for k, vv := range resp.Header {
		for _, v := range vv {
			w.Header().Add(k, v)
		}
	}
	strip(w.Header(), stripResponse)
	w.WriteHeader(resp.StatusCode)

	// Stream chunk by chunk so SSE frames reach the caller as they arrive.
	rc := http.NewResponseController(w)
	buf := make([]byte, 32*1024)
	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			if _, writeErr := w.Write(buf[:n]); writeErr != nil {
				return
			}
			_ = rc.Flush()
		}
		if readErr != nil {
			return
		}
	}
}

func main() {
	log.SetFlags(0)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		log.Fatalf("listen: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	fmt.Printf("AGTLS_READY %d\n", port)

	srv := &http.Server{Handler: http.HandlerFunc(relay)}

	// The parent owns the lifecycle: closing our stdin (or killing us)
	// shuts the relay down.
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		srv.Close()
		os.Exit(0)
	}()

	if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
		log.Fatalf("serve: %v", err)
	}
}
