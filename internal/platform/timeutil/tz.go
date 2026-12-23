package timeutil

import (
	"fmt"
	"time"
	_ "time/tzdata"
)

const DateLayout = "2006-01-02"

// Clock provides organization-aware date and timestamp resolution
// (defaulting to Asia/Yangon UTC+06:30 rather than UTC midnight).
type Clock struct {
	loc *time.Location
}

func NewClock(tzName string) (*Clock, error) {
	if tzName == "" {
		tzName = "Asia/Yangon"
	}
	loc, err := time.LoadLocation(tzName)
	if err != nil {
		return nil, fmt.Errorf("loading timezone %q: %w", tzName, err)
	}
	return &Clock{loc: loc}, nil
}

func (c *Clock) Location() *time.Location {
	if c == nil || c.loc == nil {
		return time.FixedZone("Asia/Yangon", 6*3600+30*60)
	}
	return c.loc
}

func (c *Clock) Now() time.Time {
	return time.Now().In(c.Location())
}

func (c *Clock) TodayISO() string {
	return c.Now().Format(DateLayout)
}

func ParseISODate(raw string) (time.Time, error) {
	t, err := time.Parse(DateLayout, raw)
	if err != nil {
		return time.Time{}, fmt.Errorf("invalid YYYY-MM-DD date %q: %w", raw, err)
	}
	return t, nil
}
