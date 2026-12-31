package steamstore

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
)

// RequireNoCloud is a second check for a manually confirmed no-Cloud title.
// Never infer support from the user's local on/off switch. Unavailable,
// incomplete and redirected listings cannot establish eligibility.
func RequireNoCloud(ctx context.Context, appID string) error {
	if !ValidAppID(appID) {
		return ErrNotFound
	}
	url := appDetailsURL + "?appids=" + appID + "&filters=basic,categories&l=english"
	resp, err := get(ctx, url)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.Request.URL.String() != url {
		return errors.New("redirected Steam Cloud listing")
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("checking Steam Cloud support: %s", resp.Status)
	}
	var listing map[string]struct {
		Success bool
		Data    struct {
			ID         json.Number `json:"steam_appid"`
			Type       string
			Categories []struct {
				ID          int
				Description string
			}
		}
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&listing); err != nil {
		return err
	}
	entry := listing[appID]
	unknown := errors.New("could not verify Steam Cloud support")
	if len(listing) != 1 || !entry.Success || entry.Data.ID.String() != appID || entry.Data.Type != "game" || len(entry.Data.Categories) == 0 {
		return unknown
	}
	for _, category := range entry.Data.Categories {
		if category.ID == 23 || strings.EqualFold(strings.TrimSpace(category.Description), "Steam Cloud") {
			return errors.New("Steam Cloud manages this title")
		}
		if category.ID <= 0 || strings.TrimSpace(category.Description) == "" {
			return unknown
		}
	}
	return nil
}
