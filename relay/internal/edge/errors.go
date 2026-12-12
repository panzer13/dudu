package edge

import (
	"encoding/json"
	"net/http"
	"strconv"
)

// Error codes Relay itself answers with. The body has the same shape as the plugin's own errors
// ({"ok":false,"error":{"code","message"}}) so the apps decode it with the code they already have.
const (
	CodeHostOffline = "HOST_OFFLINE"
	CodeAuth        = "RELAY_AUTH"
	CodeTextOnly    = "TEXT_ONLY"
	CodeQuota       = "QUOTA"
	CodeNotFound    = "NOT_FOUND"
	CodeMethod      = "METHOD_NOT_ALLOWED"
	CodeTooLarge    = "TOO_LARGE"
	CodeRateLimited = "RATE_LIMITED"
	CodeBusy        = "BUSY"
	CodeBanned      = "BANNED"
	CodeUpstream    = "UPSTREAM"
	CodeTimeout     = "TIMEOUT"
)

type errorBody struct {
	OK    bool        `json:"ok"`
	Error errorDetail `json:"error"`
}

type errorDetail struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// writeError sends a Relay-made answer. retryAfter is in seconds; 0 leaves the header out.
func writeError(w http.ResponseWriter, r *http.Request, status int, code, message string, retryAfter int) {
	body, _ := json.Marshal(errorBody{Error: errorDetail{Code: code, Message: message}})
	h := w.Header()
	h.Set("Content-Type", "application/json; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Length", strconv.Itoa(len(body)))
	if retryAfter > 0 {
		h.Set("Retry-After", strconv.Itoa(retryAfter))
	}
	w.WriteHeader(status)
	if r == nil || r.Method != http.MethodHead {
		w.Write(body)
	}
}
