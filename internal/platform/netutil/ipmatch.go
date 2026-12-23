package netutil

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var (
	reHostname = regexp.MustCompile(`^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$`)
	coordRe1   = regexp.MustCompile(`@(-?\d+\.\d+),(-?\d+\.\d+)`)
	coordRe2   = regexp.MustCompile(`!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)`)
	coordRe3   = regexp.MustCompile(`[?&](?:q|ll|query)=(-?\d+\.\d+),(-?\d+\.\d+)`)

	allowedMapHosts = map[string]struct{}{
		"maps.app.goo.gl": {},
		"goo.gl":          {},
		"www.google.com":  {},
		"google.com":      {},
		"maps.google.com": {},
	}
)

// NormalizeIP extracts the first client IP and strips IPv4-mapped IPv6 prefixes.
func NormalizeIP(raw string) string {
	if raw == "" {
		return ""
	}
	first, _, _ := strings.Cut(raw, ",")
	trimmed := strings.ToLower(strings.TrimSpace(first))
	trimmed = strings.TrimPrefix(trimmed, "::ffff:")
	return trimmed
}

// SanitizeAllowedIPs trims, deduplicates, and discards empty IP/CIDR/DDNS entries.
func SanitizeAllowedIPs(entries []string) []string {
	if len(entries) == 0 {
		return []string{}
	}
	seen := make(map[string]struct{}, len(entries))
	out := make([]string, 0, len(entries))
	for _, item := range entries {
		val := strings.TrimSpace(item)
		if val == "" {
			continue
		}
		key := strings.ToLower(val)
		if _, exists := seen[key]; !exists {
			seen[key] = struct{}{}
			out = append(out, val)
		}
	}
	return out
}

// MatchIPEntry checks a client IP against an exact IP, CIDR prefix, or DDNS hostname.
func MatchIPEntry(ctx context.Context, clientIPRaw, entryRaw string) bool {
	clientStr := NormalizeIP(clientIPRaw)
	entry := strings.TrimSpace(entryRaw)
	if clientStr == "" || entry == "" {
		return false
	}

	clientAddr, clientErr := netip.ParseAddr(clientStr)

	if strings.Contains(entry, "/") {
		if clientErr != nil {
			return false
		}
		prefix, err := netip.ParsePrefix(entry)
		if err != nil {
			return false
		}
		return prefix.Contains(clientAddr.Unmap())
	}

	normalizedEntry := NormalizeIP(entry)
	if entryAddr, err := netip.ParseAddr(normalizedEntry); err == nil {
		if clientErr == nil {
			return clientAddr.Unmap() == entryAddr.Unmap()
		}
		return clientStr == normalizedEntry
	}

	if reHostname.MatchString(entry) {
		lookupCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
		defer cancel()
		addrs, err := net.DefaultResolver.LookupHost(lookupCtx, entry)
		if err != nil {
			return false
		}
		for _, resolved := range addrs {
			if NormalizeIP(resolved) == clientStr {
				return true
			}
		}
	}

	return false
}

// IsPublicRoutableAddr blocks loopback, private RFC1918/RFC4193, link-local, multicast, and cloud metadata IPs.
func IsPublicRoutableAddr(addr netip.Addr) bool {
	ip := addr.Unmap()
	if !ip.IsValid() ||
		ip.IsLoopback() ||
		ip.IsPrivate() ||
		ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() ||
		ip.IsMulticast() ||
		ip.IsUnspecified() {
		return false
	}
	// Shared CGNAT 100.64.0.0/10
	if ip.Is4() {
		b := ip.As4()
		if b[0] == 100 && (b[1]&0xc0) == 64 {
			return false
		}
	}
	return true
}

// ResolveGoogleMapsCoords expands shortened Google Maps links up to 4 hops using an SSRF-hardened dialer.
func ResolveGoogleMapsCoords(ctx context.Context, rawURL string) (lat, lng float64, resolvedURL string, err error) {
	current := strings.TrimSpace(rawURL)
	if current == "" {
		return 0, 0, "", fmt.Errorf("url is required")
	}

	client := &http.Client{
		Timeout: 6 * time.Second,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
		Transport: &http.Transport{
			DialContext: (&net.Dialer{
				Timeout: 3 * time.Second,
				Control: func(_, address string, _ syscall.RawConn) error {
					host, _, splitErr := net.SplitHostPort(address)
					if splitErr != nil {
						return splitErr
					}
					addr, parseErr := netip.ParseAddr(host)
					if parseErr != nil || !IsPublicRoutableAddr(addr) {
						return fmt.Errorf("blocked non-public destination IP %q", host)
					}
					return nil
				},
			}).DialContext,
		},
	}

	for range 4 {
		parsed, parseErr := url.Parse(current)
		if parseErr != nil || parsed.Scheme != "https" {
			return 0, 0, "", fmt.Errorf("only HTTPS Google Maps links are supported")
		}
		if _, ok := allowedMapHosts[strings.ToLower(parsed.Hostname())]; !ok {
			return 0, 0, "", fmt.Errorf("only Google Maps links are supported")
		}

		if foundLat, foundLng, ok := extractCoords(current); ok {
			return foundLat, foundLng, current, nil
		}

		req, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, current, nil)
		if reqErr != nil {
			return 0, 0, "", fmt.Errorf("invalid map URL: %w", reqErr)
		}
		req.Header.Set("User-Agent", "WorkHub-MapResolver/1.1")

		resp, doErr := client.Do(req)
		if doErr != nil {
			return 0, 0, "", fmt.Errorf("resolving shortened map link: %w", doErr)
		}
		loc := resp.Header.Get("Location")
		_ = resp.Body.Close()

		if loc == "" {
			break
		}
		nextURL, relErr := parsed.Parse(loc)
		if relErr != nil {
			break
		}
		current = nextURL.String()
	}

	if foundLat, foundLng, ok := extractCoords(current); ok {
		return foundLat, foundLng, current, nil
	}
	return 0, 0, "", fmt.Errorf("could not extract coordinates from Google Maps link")
}

func extractCoords(target string) (float64, float64, bool) {
	for _, re := range []*regexp.Regexp{coordRe1, coordRe2, coordRe3} {
		m := re.FindStringSubmatch(target)
		if len(m) == 3 {
			lat, err1 := strconv.ParseFloat(m[1], 64)
			lng, err2 := strconv.ParseFloat(m[2], 64)
			if err1 == nil && err2 == nil && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 {
				return lat, lng, true
			}
		}
	}
	return 0, 0, false
}
