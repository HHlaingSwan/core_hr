export interface PublicHolidayItem {
  name: string;
  nameMyanmar?: string;
  date: string; // YYYY-MM-DD
  year: number;
  category?: string;
}

interface FallbackHolidayDef {
  name: string;
  nameMyanmar?: string;
  monthDay: string; // MM-DD
  category?: string;
}

// Embedded statutory baseline for Myanmar Gazette Public Holidays.
// Dynamically generates valid dates for any requested year when offline or when remote feed is unavailable.
const BASE_STATUTORY_HOLIDAYS: FallbackHolidayDef[] = [
  { name: "New Year's Holiday", monthDay: "01-01", category: "international" },
  { name: "New Year's Holiday", monthDay: "01-02", category: "international" },
  { name: "Independence Day", nameMyanmar: "လွတ်လပ်ရေးနေ့", monthDay: "01-04", category: "national" },
  { name: "Union Day", nameMyanmar: "ပြည်ထောင်စုနေ့", monthDay: "02-12", category: "national" },
  { name: "Union Day Holiday", monthDay: "02-13", category: "national" },
  { name: "Peasants' Day", nameMyanmar: "တောင်သူလယ်သမားနေ့", monthDay: "03-02", category: "national" },
  { name: "Full Moon of Tabaung", nameMyanmar: "တပေါင်းလပြည့်နေ့", monthDay: "03-24", category: "religious" },
  { name: "Armed Forces Day", nameMyanmar: "တပ်မတော်နေ့", monthDay: "03-27", category: "national" },
  { name: "Maha Thingyan Eve (A Kyo)", nameMyanmar: "မဟာသင်္ကြန်အကြိုနေ့", monthDay: "04-13", category: "cultural" },
  { name: "Maha Thingyan (A Kya)", nameMyanmar: "မဟာသင်္ကြန်အကျနေ့", monthDay: "04-14", category: "cultural" },
  { name: "Maha Thingyan (A Kyat)", nameMyanmar: "မဟာသင်္ကြန်အကြတ်နေ့", monthDay: "04-15", category: "cultural" },
  { name: "Maha Thingyan (A Tat)", nameMyanmar: "မဟာသင်္ကြန်အတက်နေ့", monthDay: "04-16", category: "cultural" },
  { name: "Myanmar New Year Day", nameMyanmar: "မြန်မာနှစ်ဆန်းတစ်ရက်နေ့", monthDay: "04-17", category: "cultural" },
  { name: "Labour Day", nameMyanmar: "အလုပ်သမားနေ့", monthDay: "05-01", category: "international" },
  { name: "Full Moon of Kason (Buddha Day)", nameMyanmar: "ကဆုန်လပြည့် ဗုဒ္ဓနေ့", monthDay: "05-01", category: "religious" },
  { name: "Martyrs' Day", nameMyanmar: "အာဇာနည်နေ့", monthDay: "07-19", category: "national" },
  { name: "Full Moon of Waso (Start of Buddhist Lent)", nameMyanmar: "ဝါဆိုလပြည့်နေ့", monthDay: "07-29", category: "religious" },
  { name: "Full Moon of Thadingyut (Eve)", nameMyanmar: "သီတင်းကျွတ်လပြည့် အကြိုနေ့", monthDay: "10-24", category: "religious" },
  { name: "Full Moon of Thadingyut (Festival of Lights)", nameMyanmar: "သီတင်းကျွတ်လပြည့်နေ့", monthDay: "10-25", category: "religious" },
  { name: "Full Moon of Thadingyut (Post-Day)", nameMyanmar: "သီတင်းကျွတ်လပြည့် အကျော်နေ့", monthDay: "10-26", category: "religious" },
  { name: "Full Moon of Tazaungmon (Eve)", nameMyanmar: "တန်ဆောင်မုန်းလပြည့် အကြိုနေ့", monthDay: "11-23", category: "religious" },
  { name: "Full Moon of Tazaungmon", nameMyanmar: "တန်ဆောင်မုန်းလပြည့်နေ့", monthDay: "11-24", category: "religious" },
  { name: "National Day", nameMyanmar: "အမျိုးသားနေ့", monthDay: "12-04", category: "national" },
  { name: "Christmas Day", nameMyanmar: "ခရစ္စမတ်နေ့", monthDay: "12-25", category: "religious" },
  { name: "New Year's Eve", monthDay: "12-31", category: "international" },
];

/**
 * Returns dynamic fallback holiday items formatted for any given year.
 */
export function getFallbackHolidays(year: number): PublicHolidayItem[] {
  return BASE_STATUTORY_HOLIDAYS.map((h) => ({
    name: h.name,
    nameMyanmar: h.nameMyanmar,
    date: `${year}-${h.monthDay}`,
    year,
    category: h.category,
  }));
}

/**
 * Expands multi-day holiday ranges (e.g. YYYY-04-13 to YYYY-04-16) into
 * discrete individual date records for day-by-day leave matching.
 */
function expandDateRange(
  name: string,
  startDateStr: string,
  endDateStr: string | undefined,
  year: number,
  category?: string,
  nameMyanmar?: string
): PublicHolidayItem[] {
  if (!endDateStr || startDateStr === endDateStr) {
    return [{ name, nameMyanmar, date: startDateStr, year, category }];
  }

  const items: PublicHolidayItem[] = [];
  const current = new Date(startDateStr);
  const end = new Date(endDateStr);

  while (current <= end) {
    items.push({
      name,
      nameMyanmar,
      date: current.toISOString().split("T")[0],
      year,
      category,
    });
    current.setDate(current.getDate() + 1);
  }

  return items;
}

/**
 * Fetches the official Myanmar Gazette public holidays dynamically from the
 * curated open-source GitHub feed (Option B).
 * Automatically falls back to local embedded dates if offline or unreachable.
 */
export async function fetchMyanmarGazetteHolidays(
  year: number = new Date().getFullYear()
): Promise<PublicHolidayItem[]> {
  const feedUrl = `https://raw.githubusercontent.com/AungMyoKyaw/myanmar-public-holidays-${year}/master/src/lib/data/holidays.ts`;

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4000); // 4-second timeout guard

    const response = await fetch(feedUrl, { signal: controller.signal });
    clearTimeout(timeoutId);

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} from holiday feed`);
    }

    const tsContent = await response.text();

    // Parse holiday objects from the raw TypeScript array
    const holidayBlockMatch = tsContent.match(/export\s+const\s+holidays:\s*Holiday\[\]\s*=\s*\[([\s\S]*?)\];/);
    if (!holidayBlockMatch) {
      throw new Error("Unable to parse holidays array format from remote file");
    }

    const block = holidayBlockMatch[1];
    const objectRegex = /\{([\s\S]*?)\}/g;
    let match: RegExpExecArray | null;
    const expandedHolidays: PublicHolidayItem[] = [];

    while ((match = objectRegex.exec(block)) !== null) {
      const objBody = match[1];

      const nameMatch = objBody.match(/name:\s*['"`]([^'"`]+)['"`]/);
      const nameMmMatch = objBody.match(/nameMyanmar:\s*['"`]([^'"`]+)['"`]/);
      const startMatch = objBody.match(/startDate:\s*['"`]([^'"`]+)['"`]/);
      const endMatch = objBody.match(/endDate:\s*['"`]([^'"`]+)['"`]/);
      const categoryMatch = objBody.match(/category:\s*['"`]([^'"`]+)['"`]/);

      if (nameMatch && startMatch) {
        const name = nameMatch[1];
        const startDate = startMatch[1];
        const endDate = endMatch ? endMatch[1] : undefined;
        const nameMyanmar = nameMmMatch ? nameMmMatch[1] : undefined;
        const category = categoryMatch ? categoryMatch[1] : undefined;

        // Skip tentative / unconfirmed TBD dates that cannot be stored as valid SQL dates
        if (/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
          const validEndDate = endDate && /^\d{4}-\d{2}-\d{2}$/.test(endDate) ? endDate : undefined;
          const expanded = expandDateRange(name, startDate, validEndDate, year, category, nameMyanmar);
          expandedHolidays.push(...expanded);
        }
      }
    }

    if (expandedHolidays.length > 0) {
      console.log(`✓ [HolidayFeed] Dynamically fetched ${expandedHolidays.length} holiday days from GitHub for ${year}`);
      return expandedHolidays;
    }

    throw new Error("Parsed empty holiday list from remote feed");
  } catch (error: any) {
    console.warn(`⚠️ [HolidayFeed] Remote feed unavailable (${error.message || error}). Using dynamic gazette fallback for ${year}.`);
    return getFallbackHolidays(year);
  }
}
