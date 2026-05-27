// Scheduled: runs every 5 minutes.
// Polls Open-Meteo for weather probabilities and maps them to Polymarket event IDs.
// Writes latest probabilities to WEATHER_STATE KV and snapshots to D1.

import type { Env } from '../types';

interface OpenMeteoResponse {
  hourly?: {
    time: string[];
    precipitation_probability?: number[];
    temperature_2m?: number[];
    wind_speed_10m?: number[];
  };
}

// Example mappings from weather variables to Polymarket event condition IDs.
// In production, these come from an operator-configured KV key "event_mappings".
// For demo mode, we use placeholder condition IDs that the operator can replace.
const DEMO_EVENT_MAPPINGS = [
  {
    condition_id: 'DEMO_LONDON_RAIN_JUN2026',
    question: 'Will it rain in London in June 2026?',
    lat: 51.5074,
    lon: -0.1278,
    variable: 'precipitation_probability',
    threshold: 50, // >50% chance of rain = YES
  },
  {
    condition_id: 'DEMO_NYC_HEATWAVE_JUN2026',
    question: 'Will NYC have a heatwave (>35°C) in June 2026?',
    lat: 40.7128,
    lon: -74.006,
    variable: 'temperature_2m',
    threshold: 35, // max temp >35°C = YES
  },
];

async function fetchOpenMeteo(lat: number, lon: number): Promise<OpenMeteoResponse> {
  const url = new URL('https://api.open-meteo.com/v1/forecast');
  url.searchParams.set('latitude', String(lat));
  url.searchParams.set('longitude', String(lon));
  url.searchParams.set('hourly', 'precipitation_probability,temperature_2m,wind_speed_10m');
  url.searchParams.set('forecast_days', '7');
  const resp = await fetch(url.toString());
  if (!resp.ok) throw new Error(`Open-Meteo ${resp.status}`);
  return resp.json() as Promise<OpenMeteoResponse>;
}

function calcProbability(
  data: OpenMeteoResponse,
  variable: string,
  threshold: number
): { probability: number; forecast_value: number } {
  const values = (data.hourly as Record<string, number[] | undefined>)[variable] ?? [];
  if (values.length === 0) return { probability: 0.5, forecast_value: 0 };

  if (variable === 'precipitation_probability') {
    const avg = values.slice(0, 24).reduce((a, b) => a + b, 0) / Math.min(values.length, 24);
    return { probability: avg / 100, forecast_value: avg };
  }

  // For temperature: probability = fraction of next 24h readings above threshold
  const next24 = values.slice(0, 24);
  const above = next24.filter((v) => v >= threshold).length;
  const max = Math.max(...next24);
  return { probability: above / next24.length, forecast_value: max };
}

export async function pollWeather(env: Env): Promise<void> {
  for (const mapping of DEMO_EVENT_MAPPINGS) {
    try {
      const data = await fetchOpenMeteo(mapping.lat, mapping.lon);
      const { probability, forecast_value } = calcProbability(data, mapping.variable, mapping.threshold);

      // Persist to D1 if available (optional - see SETUP.md to enable)
      if (env.DB) {
        // Ensure the event row exists in D1
        await env.DB.prepare(
          `INSERT OR IGNORE INTO polymarket_events (condition_id, question, token_ids)
           VALUES (?, ?, ?)`
        )
          .bind(mapping.condition_id, mapping.question, JSON.stringify(['TOKEN_YES', 'TOKEN_NO']))
          .run();

        // Write snapshot to D1 for backtesting
        await env.DB.prepare(
          `INSERT INTO weather_event_data (condition_id, source, forecast_value, probability)
           VALUES (?, 'open-meteo', ?, ?)`
        )
          .bind(mapping.condition_id, forecast_value, probability)
          .run();
      }

      // Write latest to KV for hot-path reads by TradingEngine DO
      const state = {
        probability,
        source: 'open-meteo' as const,
        forecast_value,
        updated_at: new Date().toISOString(),
        condition_id: mapping.condition_id,
      };
      await env.WEATHER_STATE.put(
        `event::${mapping.condition_id}`,
        JSON.stringify(state),
        { expirationTtl: 3600 } // Expire after 1h if polling stops
      );
    } catch (err) {
      console.error(`[weather-poller] Failed for ${mapping.condition_id}:`, err);
    }
  }
}
