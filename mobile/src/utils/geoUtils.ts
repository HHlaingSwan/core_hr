import * as Location from "expo-location";

export interface OfficeLocation {
  name: string;
  latitude: number;
  longitude: number;
  radiusMeters: number;
}

// 4 Official Corporate Offices for Geofencing
// Authoritative calculation and geofence is validated by backend on port 5432 / 5050.
export const CORPORATE_OFFICES: OfficeLocation[] = [
  {
    name: "Yangon HQ - M Tower",
    latitude: 16.8236,
    longitude: 96.1309,
    radiusMeters: 300, // 300m perimeter
  },
  {
    name: "Mandalay Office - 73rd Street",
    latitude: 21.975,
    longitude: 96.0836,
    radiusMeters: 250, // 250m perimeter
  },
  {
    name: "Naypyitaw Call Center",
    latitude: 19.8355,
    longitude: 96.1965,
    radiusMeters: 300, // 300m perimeter
  },
  {
    name: "Operation & Development Office",
    latitude: 16.872,
    longitude: 96.1265,
    radiusMeters: 250, // 250m perimeter
  },
];

export const DEFAULT_OFFICE: OfficeLocation = CORPORATE_OFFICES[0];

export interface GeofenceResult {
  isInside: boolean;
  distanceMeters: number;
  formattedDistance: string;
  officeName: string;
}

/**
 * Calculates distance in meters between two geographical points using the Haversine formula
 */
export function calculateDistanceMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 6371e3; // Earth radius in meters
  const phi1 = (lat1 * Math.PI) / 180;
  const phi2 = (lat2 * Math.PI) / 180;
  const deltaPhi = ((lat2 - lat1) * Math.PI) / 180;
  const deltaLambda = ((lon2 - lon1) * Math.PI) / 180;

  const a =
    Math.sin(deltaPhi / 2) * Math.sin(deltaPhi / 2) +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(deltaLambda / 2) * Math.sin(deltaLambda / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return Math.round(R * c);
}

/**
 * Human-readable distance formatter
 */
export function formatDistance(meters: number): string {
  if (meters < 1000) {
    return `${meters}m`;
  }
  return `${(meters / 1000).toFixed(1)} km`;
}

/**
 * Validates whether coordinates fall inside a specific office geofence
 */
export function checkGeofence(
  lat: number,
  lon: number,
  office: OfficeLocation = DEFAULT_OFFICE
): GeofenceResult {
  const distance = calculateDistanceMeters(
    lat,
    lon,
    office.latitude,
    office.longitude
  );

  return {
    isInside: distance <= office.radiusMeters,
    distanceMeters: distance,
    formattedDistance: formatDistance(distance),
    officeName: office.name,
  };
}

/**
 * Validates whether coordinates fall inside ANY of the corporate offices.
 * If inside, returns that office; if outside all, returns closest office and distance.
 */
export function checkMultiOfficeGeofence(
  lat: number,
  lon: number,
  offices: OfficeLocation[] = CORPORATE_OFFICES
): GeofenceResult {
  const targetOffices = offices.length > 0 ? offices : CORPORATE_OFFICES;

  // Check if inside any registered office
  for (const office of targetOffices) {
    const distance = calculateDistanceMeters(
      lat,
      lon,
      office.latitude,
      office.longitude
    );
    if (distance <= office.radiusMeters) {
      return {
        isInside: true,
        distanceMeters: distance,
        formattedDistance: formatDistance(distance),
        officeName: office.name,
      };
    }
  }

  // If outside all, find closest office
  let closestOffice = targetOffices[0];
  let minDistance = calculateDistanceMeters(
    lat,
    lon,
    targetOffices[0].latitude,
    targetOffices[0].longitude
  );

  for (let i = 1; i < targetOffices.length; i++) {
    const dist = calculateDistanceMeters(
      lat,
      lon,
      targetOffices[i].latitude,
      targetOffices[i].longitude
    );
    if (dist < minDistance) {
      minDistance = dist;
      closestOffice = targetOffices[i];
    }
  }

  return {
    isInside: false,
    distanceMeters: minDistance,
    formattedDistance: formatDistance(minDistance),
    officeName: closestOffice.name,
  };
}

export interface LocationPunchResult {
  permissionStatus: "granted" | "denied" | "undetermined" | "error";
  coords: {
    latitude: number;
    longitude: number;
    accuracy?: number | null;
  } | null;
  geofence: GeofenceResult | null;
  locationLabel: string;
  streetAddress?: string;
  isMocked?: boolean;
  verificationStatus: "verified" | "remote" | "unverified";
  error?: string;
}

function withTimeout<T>(promise: Promise<T>, ms: number, errorMessage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(errorMessage)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/**
 * Requests native permission and acquires location, checking against corporate offices
 */
export async function acquirePunchLocation(
  offices: OfficeLocation[] = CORPORATE_OFFICES
): Promise<LocationPunchResult> {
  try {
    let { status } = await withTimeout(
      Location.getForegroundPermissionsAsync(),
      4000,
      "Location permission check timed out"
    );

    if (status !== "granted") {
      const permissionResponse = await withTimeout(
        Location.requestForegroundPermissionsAsync(),
        15000,
        "Location permission prompt timed out"
      );
      status = permissionResponse.status;
    }

    if (status !== "granted") {
      return {
        permissionStatus: "denied",
        coords: null,
        geofence: null,
        locationLabel: "Location Denied",
        verificationStatus: "unverified",
        error: "Location permission is required to check in or out.",
      };
    }

    const servicesEnabled = await Location.hasServicesEnabledAsync().catch(() => true);
    if (!servicesEnabled) {
      return {
        permissionStatus: "error",
        coords: null,
        geofence: null,
        locationLabel: "GPS Disabled",
        verificationStatus: "unverified",
        error: "Please turn on device Location / GPS services and try again.",
      };
    }

    // 1. Fast-path: use recent cached location (< 60s, <= 300m accuracy) if available
    let location: Location.LocationObject | null = await Location.getLastKnownPositionAsync({
      maxAge: 60000,
      requiredAccuracy: 300,
    }).catch(() => null);

    // 2. Otherwise acquire live fix with 6s timeout, falling back to slightly older cached fix
    if (!location) {
      try {
        location = await withTimeout(
          Location.getCurrentPositionAsync({
            accuracy: Location.Accuracy.Balanced,
          }),
          6000,
          "Location request timed out"
        );
      } catch {
        location = await Location.getLastKnownPositionAsync({
          maxAge: 300000,
        }).catch(() => null);
      }
    }

    if (!location) {
      return {
        permissionStatus: "granted",
        coords: null,
        geofence: null,
        locationLabel: "GPS Timeout",
        verificationStatus: "unverified",
        error: "Could not obtain GPS fix. Move near a window or enable Wi-Fi/GPS.",
      };
    }

    const { latitude, longitude, accuracy } = location.coords;
    const isMocked = Boolean((location as any).mocked);
    const geofence = checkMultiOfficeGeofence(latitude, longitude, offices);

    let streetAddress: string | undefined;
    if (!geofence.isInside) {
      try {
        const [geo] = await withTimeout(
          Location.reverseGeocodeAsync({ latitude, longitude }),
          2000,
          "Reverse geocode timed out"
        );
        if (geo) {
          streetAddress = [geo.street, geo.district, geo.city]
            .filter(Boolean)
            .join(", ");
        }
      } catch {
        // Fallback silently if geocoder unavailable or timed out
      }
    }

    return {
      permissionStatus: "granted",
      coords: { latitude, longitude, accuracy },
      geofence,
      streetAddress,
      isMocked,
      locationLabel: geofence.isInside
        ? geofence.officeName
        : streetAddress || `Off-Site (${geofence.formattedDistance})`,
      verificationStatus: geofence.isInside ? "verified" : "remote",
    };
  } catch (err: any) {
    return {
      permissionStatus: "error",
      coords: null,
      geofence: null,
      locationLabel: "Location Unavailable",
      verificationStatus: "unverified",
      error: err?.message || "Unknown location error",
    };
  }
}
