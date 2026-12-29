import { json, type RequestHandler } from '@sveltejs/kit';
import { getBufferStats, getLatestReading, getRamDbStats, getLastStorm } from '$lib/server/buffer';

export const GET: RequestHandler = () => {
  const bufferStats = getBufferStats();
  const dbStats = getRamDbStats(); // Served 100% from RAM to prevent disk wakeups
  const latest = getLatestReading();
  const lastStorm = getLastStorm();

  return json({
    status: 'healthy',
    timestamp: Math.floor(Date.now() / 1000),
    latest_reading: latest,
    last_storm: lastStorm,
    buffer: bufferStats,
    database: dbStats
  });
};
