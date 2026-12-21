export interface RiderLocationInput {
  lat: number;
  lng: number;
  speed?: number;
  heading?: number;
}

export interface NearestRider {
  rider_id: string;
  distance_km: number;
  lat: number;
  lng: number;
  received_at: string;
}
