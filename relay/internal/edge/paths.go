package edge

import (
	"net/http"
	"strings"
)

type class uint8

const (
	classProbe  class = iota + 1 // POST /api/v1/probe: no credential
	classTicket                  // /api/v1/file/video/stream/<ticket>: the ticket in the path is the credential
	classAPI                     // every other /api/v1/...: Authorization: Bearer
	classOpen                    // /web/open: Authorization: Bearer
	classUI                      // /ui/...: cookie dudu_ui
)

func (c class) String() string {
	switch c {
	case classProbe:
		return "probe"
	case classTicket:
		return "ticket"
	case classAPI:
		return "api"
	case classOpen:
		return "open"
	case classUI:
		return "ui"
	}
	return "other"
}

const (
	pathProbe   = "/api/v1/probe"
	pathAPI     = "/api/v1/"
	pathFile    = "/api/v1/file/"
	pathTicket  = "/api/v1/file/video/stream/"
	pathRequest = "/api/v1/request"
	pathOpen    = "/web/open"
	pathUI      = "/ui/"
)

type route struct {
	class  class
	ticket string // classTicket: what follows the stream prefix
	// file: the path is under /api/v1/file/. Text mode refuses it, and a request on it counts as one of the few large transfers.
	file bool
	// rpc: /api/v1/request, the one API path text mode puts a size cap on.
	rpc bool
}

// classify maps a request target to one of the paths Dudu uses. Anything else is not found.
//
// It works on the raw target, after refusing every spelling whose meaning the plugin could read
// differently (dot segments, encoded dots and slashes, backslashes, empty segments): the plugin
// parses the path as a WHATWG URL, which resolves "/api/v1/../web/open" to "/web/open", so a
// prefix check on an unclean path would let a request past the gate it is meant to meet.
func classify(target string) (route, bool) {
	p := target
	if i := strings.IndexByte(p, '?'); i >= 0 {
		p = p[:i]
	}
	if !cleanPath(p) {
		return route{}, false
	}
	switch {
	case p == pathProbe:
		return route{class: classProbe}, true
	case strings.HasPrefix(p, pathTicket):
		return route{class: classTicket, ticket: p[len(pathTicket):], file: true}, true
	case p == pathOpen:
		return route{class: classOpen}, true
	case strings.HasPrefix(p, pathUI):
		return route{class: classUI}, true
	case strings.HasPrefix(p, pathAPI):
		return route{class: classAPI, file: strings.HasPrefix(p, pathFile), rpc: p == pathRequest}, true
	}
	return route{}, false
}

func pathByteOK(c byte) bool {
	switch {
	case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9':
		return true
	}
	return strings.IndexByte("-._~!$&'()*+,;=:@%/", c) >= 0
}

func hexVal(c byte) (byte, bool) {
	switch {
	case c >= '0' && c <= '9':
		return c - '0', true
	case c >= 'a' && c <= 'f':
		return c - 'a' + 10, true
	case c >= 'A' && c <= 'F':
		return c - 'A' + 10, true
	}
	return 0, false
}

func cleanPath(p string) bool {
	if len(p) == 0 || len(p) > 2048 || p[0] != '/' {
		return false
	}
	for i := 0; i < len(p); i++ {
		c := p[i]
		if !pathByteOK(c) {
			return false
		}
		if c != '%' {
			continue
		}
		if i+2 >= len(p) {
			return false
		}
		hi, ok1 := hexVal(p[i+1])
		lo, ok2 := hexVal(p[i+2])
		if !ok1 || !ok2 {
			return false
		}
		switch v := hi<<4 | lo; {
		case v < 0x20, v == 0x7f, v == '/', v == '\\', v == '.':
			return false
		}
		i += 2
	}
	segments := strings.Split(p[1:], "/")
	for i, s := range segments {
		if s == "." || s == ".." || (s == "" && i != len(segments)-1) {
			return false
		}
	}
	return true
}

// methodAllowed keeps out the methods Dudu never uses (CONNECT, TRACE, WebDAV...).
func methodAllowed(m string) bool {
	switch m {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		return true
	}
	return false
}
