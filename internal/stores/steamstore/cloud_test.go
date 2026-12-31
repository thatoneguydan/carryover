package steamstore

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func serveCloudDetails(t *testing.T, handler http.HandlerFunc) {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	previous := appDetailsURL
	appDetailsURL = server.URL + "/details"
	t.Cleanup(func() { appDetailsURL = previous })
}

func TestRequireNoCloudInvalidAppID(t *testing.T) {
	serveCloudDetails(t, func(w http.ResponseWriter, r *http.Request) {
		t.Error("invalid app ID reached the store")
		w.WriteHeader(http.StatusBadRequest)
	})
	for _, id := range []string{"", " 42", "-1", "42&appids=1", "4294967296"} {
		require.ErrorIs(t, RequireNoCloud(context.Background(), id), ErrNotFound, "app ID %q", id)
	}
}

func TestRequireNoCloud(t *testing.T) {
	const (
		single = `{"id":2,"description":"Single-player"}`
		plain  = `{"success":true,"data":{"steam_appid":42,"type":"game","categories":[` + single + `]}}`
		valid  = `{"42":` + plain + `}`
	)
	categories := func(rows string) string {
		return `{"42":{"success":true,"data":{"steam_appid":42,"type":"game","categories":[` + rows + `]}}}`
	}

	for _, tc := range []struct {
		name   string
		status int
		body   string
		allow  bool
	}{
		{"confirmed no Cloud", 200, valid, true},
		{"several non-Cloud features", 200, categories(single + `,{"id":22,"description":"Steam Achievements"}`), true},
		{"Cloud by ID after another feature", 200, categories(single + `,{"id":23,"description":"Localized label"}`), false},
		{"Cloud by normalized label", 200, categories(`{"id":777,"description":"  sTeAm ClOuD "}`), false},
		{"failed lookup", 200, `{"42":{"success":false}}`, false},
		{"missing data", 200, `{"42":{"success":true}}`, false},
		{"missing categories", 200, `{"42":{"success":true,"data":{"steam_appid":42,"type":"game"}}}`, false},
		{"empty categories", 200, categories(""), false},
		{"missing category ID", 200, categories(single + `,{"description":"Unknown"}`), false},
		{"missing category label", 200, categories(`{"id":2}`), false},
		{"blank category label", 200, categories(`{"id":2,"description":"  "}`), false},
		{"wrong listing key", 200, `{"7":` + plain + `}`, false},
		{"wrong embedded ID", 200, `{"42":{"success":true,"data":{"steam_appid":7,"type":"game","categories":[` + single + `]}}}`, false},
		{"multiple listings for requested ID", 200, `{"42":` + plain + `,"7":` + plain + `}`, false},
		{"not a game", 200, `{"42":{"success":true,"data":{"steam_appid":42,"type":"dlc","categories":[` + single + `]}}}`, false},
		{"truncated JSON", 200, `{"42":`, false},
		{"redirect to plausible listing", 302, valid, false},
		{"rate limited", 429, valid, false},
		{"service unavailable", 503, valid, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			serveCloudDetails(t, func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/details" {
					q := r.URL.Query()
					assert.Equal(t, "42", q.Get("appids"))
					assert.Equal(t, "basic,categories", q.Get("filters"))
					assert.Equal(t, "english", q.Get("l"))
					if tc.status == http.StatusFound {
						http.Redirect(w, r, "/other", http.StatusFound)
						return
					}
					w.WriteHeader(tc.status)
				}
				_, _ = io.WriteString(w, tc.body)
			})
			err := RequireNoCloud(context.Background(), "42")
			if tc.allow {
				require.NoError(t, err)
			} else {
				require.Error(t, err, "unverified title accepted for sync")
			}
		})
	}
}
