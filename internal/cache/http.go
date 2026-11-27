package cache

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
)

const Version = "0.2.0"

func (a *Store) Handler() http.Handler {
	mux := http.NewServeMux()
	a.contextDiffRoutes(mux)
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		write(w, 200, map[string]any{"status": "ok", "sessions": len(a.List()), "version": Version, "runtime": "go"})
	})
	mux.HandleFunc("GET /info", func(w http.ResponseWriter, r *http.Request) {
		write(w, 200, map[string]any{"storage": "process-local-memory", "runtime": "go", "sessions": len(a.List()), "compression": a.cfg.Compression})
	})
	mux.HandleFunc("POST /sessions", func(w http.ResponseWriter, r *http.Request) {
		var req CreateRequest
		if !decode(w, r, &req, a.cfg.Server.MaxSessionBytes, true) {
			return
		}
		out, err := a.Create(req)
		respond(w, 200, out, err)
	})
	mux.HandleFunc("GET /sessions", func(w http.ResponseWriter, r *http.Request) { write(w, 200, map[string]any{"sessions": a.List()}) })
	mux.HandleFunc("DELETE /sessions/{id}", func(w http.ResponseWriter, r *http.Request) { a.Delete(r.PathValue("id")); w.WriteHeader(204) })
	mux.HandleFunc("POST /sessions/{id}/messages", func(w http.ResponseWriter, r *http.Request) {
		var req AppendRequest
		if !decode(w, r, &req, a.cfg.Server.MaxSessionBytes, false) {
			return
		}
		out, err := a.Append(r.PathValue("id"), req)
		respond(w, 200, out, err)
	})
	mux.HandleFunc("GET /sessions/{id}/context", func(w http.ResponseWriter, r *http.Request) {
		out, err := a.Fetch(r.PathValue("id"))
		respond(w, 200, out, err)
	})
	mux.HandleFunc("POST /sessions/{id}/compact", func(w http.ResponseWriter, r *http.Request) {
		status, out, err := a.Compact(r.PathValue("id"))
		respond(w, status, out, err)
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if a.cfg.Server.PermissiveCORS {
			w.Header().Set("Access-Control-Allow-Origin", "*")
			w.Header().Set("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
			if r.Method == "OPTIONS" {
				w.WriteHeader(204)
				return
			}
		}
		mux.ServeHTTP(w, r)
	})
}
func decode(w http.ResponseWriter, r *http.Request, v any, limit int, optional bool) bool {
	r.Body = http.MaxBytesReader(w, r.Body, int64(limit)+4096)
	d := json.NewDecoder(r.Body)
	d.DisallowUnknownFields()
	err := d.Decode(v)
	if optional && err == io.EOF {
		return true
	}
	if err == nil {
		var extra any
		if d.Decode(&extra) == io.EOF {
			return true
		}
		err = errors.New("expected one JSON object")
	}
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		write(w, 413, map[string]any{"error": "request body too large"})
	} else {
		write(w, 400, map[string]any{"error": "invalid JSON request: " + err.Error()})
	}
	return false
}
func respond(w http.ResponseWriter, status int, out any, err error) {
	if err != nil {
		var f *Fault
		if errors.As(err, &f) {
			write(w, f.Status, map[string]string{"error": f.Message})
		} else {
			write(w, 500, map[string]string{"error": "internal service error"})
		}
		return
	}
	write(w, status, out)
}
func write(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
