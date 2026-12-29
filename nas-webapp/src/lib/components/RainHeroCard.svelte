<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { formatRain, formatRainRate, STORM_GAP_SECONDS, type StormSummary, type UnitSystem, type WeatherReading } from '$lib/types';

  export let reading: WeatherReading | null = null;
  export let unit: UnitSystem = 'imperial';
  export let rainToday: number = 0;
  export let monthTotal: number = 0;
  export let yearTotal: number = 0;
  export let rainHourly24h: number[] = [];
  export let lastStorm: StormSummary | null = null;
  export let isOnline: boolean = true;

  // Northern Virginia (IAD/DCA) monthly precipitation normals in inches (Jan-Dec)
  const MONTHLY_NORMALS_IN = [3.05, 2.75, 3.55, 3.30, 4.30, 4.10, 4.05, 3.55, 3.85, 3.45, 3.15, 3.40];
  const ANNUAL_NORMAL_IN = Math.round(MONTHLY_NORMALS_IN.reduce((sum, v) => sum + v, 0) * 100) / 100;
  const LAP_BAR_COLORS = ['bg-sky-500', 'bg-emerald-500', 'bg-amber-500', 'bg-violet-500', 'bg-rose-500'];

  function getLapBar(total: number, normal: number): { pct: number; baseClass: string; fillClass: string; fillWidth: number } {
    if (normal <= 0 || total <= 0) {
      return { pct: 0, baseClass: '', fillClass: LAP_BAR_COLORS[0], fillWidth: 0 };
    }
    const exactPct = (total / normal) * 100;
    const pct = Math.round(exactPct);
    const lap = Math.floor(Math.max(0, exactPct - 0.0001) / 100);
    if (lap <= 0) {
      return {
        pct,
        baseClass: '',
        fillClass: LAP_BAR_COLORS[0],
        fillWidth: Math.min(100, Math.max(0, exactPct))
      };
    }
    const prevIdx = Math.min(lap - 1, LAP_BAR_COLORS.length - 1);
    const currIdx = Math.min(lap, LAP_BAR_COLORS.length - 1);
    return {
      pct,
      baseClass: LAP_BAR_COLORS[prevIdx],
      fillClass: LAP_BAR_COLORS[currIdx],
      fillWidth: lap >= LAP_BAR_COLORS.length ? 100 : Math.min(100, Math.max(0, exactPct - lap * 100))
    };
  }

  let nowSec = Math.floor(Date.now() / 1000);
  let timer: ReturnType<typeof setInterval> | null = null;

  onMount(() => {
    timer = setInterval(() => {
      nowSec = Math.floor(Date.now() / 1000);
    }, 30000);
  });

  onDestroy(() => {
    if (timer) clearInterval(timer);
  });

  function getRainIntensity(rateInHr: number): { label: string; color: string } {
    if (!isOnline) return { label: 'Offline', color: 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-slate-700' };
    if (rateInHr <= 0) return { label: 'Dry', color: 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-700' };
    if (rateInHr < 0.10) return { label: 'Light Rain', color: 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/20' };
    if (rateInHr < 0.30) return { label: 'Moderate Rain', color: 'bg-cyan-500/10 text-cyan-600 dark:text-cyan-400 border-cyan-500/20' };
    return { label: 'Heavy Downpour', color: 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border-indigo-500/20' };
  }

  function formatAgo(ts: number, currentSec: number): string {
    const diff = Math.max(0, currentSec - ts);
    if (diff < 60) return 'just now';
    const mins = Math.floor(diff / 60);
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    return `${days}d ago`;
  }

  function formatDuration(sec: number): string {
    const mins = Math.round(sec / 60);
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  }

  $: isRaining = isOnline && (reading?.rain_rate_in_hr || 0) > 0;
  $: intensity = getRainIntensity(reading?.rain_rate_in_hr || 0);
  $: bars = rainHourly24h.length === 24 ? rainHourly24h : new Array(24).fill(0);
  $: maxBar = Math.max(...bars, 0);
  $: stormDurationSec = lastStorm ? Math.max(0, lastStorm.endTimestamp - lastStorm.startTimestamp) : 0;
  $: activeStormTotal = reading?.storm_rain_in ?? (lastStorm && (nowSec - lastStorm.endTimestamp <= STORM_GAP_SECONDS) ? lastStorm.totalIn : 0);
  $: stormDurationText = stormDurationSec >= 60 ? ` (lasted ${formatDuration(stormDurationSec)})` : '';
  $: stormTotalText = lastStorm ? `${formatRain(lastStorm.totalIn, unit)}${stormDurationText}` : '';
  $: stormAgoText = lastStorm ? formatAgo(lastStorm.endTimestamp, nowSec) : '';
  $: stormTitle = lastStorm && lastStorm.peakRateInHr > 0
    ? `Peak rate: ${formatRainRate(lastStorm.peakRateInHr, unit)} (resets after 12h dry)`
    : 'Resets after 12h dry';

  $: currentMonthAvgIn = MONTHLY_NORMALS_IN[new Date(nowSec * 1000).getMonth()] ?? 3.40;
  $: monthBar = getLapBar(monthTotal, currentMonthAvgIn);
  $: yearBar = getLapBar(yearTotal, ANNUAL_NORMAL_IN);
</script>

<div class="relative overflow-hidden rounded-2xl bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 p-5 sm:p-6 shadow-sm transition-colors flex flex-col justify-between h-full flex-1">
  <!-- Active Rain Ambient Glow & Subtle Rain Streaks -->
  {#if isRaining}
    <div class="absolute inset-0 pointer-events-none bg-gradient-to-b from-sky-500/10 via-sky-500/[0.02] to-transparent"></div>
    <svg class="absolute inset-0 w-full h-full pointer-events-none opacity-20 dark:opacity-25 text-sky-400" preserveAspectRatio="none" viewBox="0 0 320 220">
      <line x1="48" y1="12" x2="40" y2="44" stroke="currentColor" stroke-width="1" stroke-linecap="round" />
      <line x1="124" y1="24" x2="114" y2="62" stroke="currentColor" stroke-width="1" stroke-linecap="round" />
      <line x1="196" y1="8" x2="188" y2="38" stroke="currentColor" stroke-width="1" stroke-linecap="round" />
      <line x1="258" y1="30" x2="248" y2="68" stroke="currentColor" stroke-width="1" stroke-linecap="round" />
      <line x1="292" y1="16" x2="284" y2="46" stroke="currentColor" stroke-width="1" stroke-linecap="round" />
      <line x1="88" y1="58" x2="80" y2="88" stroke="currentColor" stroke-width="1" stroke-linecap="round" />
    </svg>
  {/if}

  <!-- Top: Card Label & Intensity Badge -->
  <div class="relative z-10 flex items-start justify-between mb-3">
    <div>
      <span class="text-[11px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500 font-mono">
        Rainfall &amp; Rate
      </span>
      <div class="text-sm font-mono font-medium text-slate-500 dark:text-slate-400 mt-0.5">
        Live Rate: <strong class="text-slate-700 dark:text-slate-200">{isOnline ? formatRainRate(reading?.rain_rate_in_hr, unit) : '--'}</strong>
      </div>
    </div>

    <!-- Active Rain Intensity Badge -->
    <div class="px-2.5 py-1 rounded-full text-xs font-mono font-medium border {intensity.color}">
      {intensity.label}
    </div>
  </div>

  <!-- Middle: Hero Today's Rain, Last Rain & 24h Hourly Bar Sparkline -->
  <div class="relative z-10 my-2">
    <div class="flex items-baseline gap-2.5">
      <span class="text-5xl sm:text-6xl font-bold font-mono tracking-tight tabular-nums text-slate-900 dark:text-slate-100">
        {formatRain(reading?.rain_today_in ?? rainToday, unit)}
      </span>
      <span class="text-sm font-mono text-slate-400 uppercase tracking-wider">
        Today
      </span>
    </div>

    {#if lastStorm}
      <div
        class="text-xs font-mono text-slate-400 dark:text-slate-500 mt-1"
        title={stormTitle}
      >
        {#if isRaining}
          Current storm: {stormTotalText}
        {:else}
          Last storm: {stormAgoText} · {stormTotalText}
        {/if}
      </div>
    {/if}

    <!-- 24-Hour Hourly Rain Bar Sparkline -->
    <div class="mt-4 h-7 flex items-end gap-1" title="Hourly rainfall over the last 24 hours">
      {#each bars as val, idx}
        {@const pct = maxBar > 0 && val > 0 ? Math.max(18, Math.round((val / maxBar) * 100)) : 0}
        <div
          class="flex-1 rounded-full transition-all duration-300 {val > 0
            ? 'bg-sky-500/80 dark:bg-sky-400/80'
            : 'bg-slate-200/70 dark:bg-slate-800/90'}"
          style="height: {val > 0 ? `${pct}%` : '3px'}"
          title="{23 - idx === 0 ? 'Current hour' : `${23 - idx}h ago`}: {formatRain(val, unit)}"
        ></div>
      {/each}
    </div>
  </div>

  <!-- Bottom: 3-Cell Accumulation Grid -->
  <div class="relative z-10 grid grid-cols-3 gap-3 pt-4 border-t border-slate-100 dark:border-slate-800/80 text-center sm:text-left min-h-[72px] items-start">
    <!-- Storm Total -->
    <div class="flex flex-col">
      <span class="text-[11px] uppercase font-bold tracking-wider text-slate-400 dark:text-slate-500 font-mono">
        Storm
      </span>
      <span class="text-base sm:text-lg font-semibold font-mono tabular-nums text-slate-800 dark:text-slate-200 mt-0.5">
        {formatRain(activeStormTotal, unit)}
      </span>
    </div>

    <!-- Month & Year Accumulations with Multi-Lap Normal Bars -->
    {#each [
      { label: 'Month', total: monthTotal, normal: currentMonthAvgIn, bar: monthBar },
      { label: 'Year', total: yearTotal, normal: ANNUAL_NORMAL_IN, bar: yearBar }
    ] as period}
      <div class="flex flex-col">
        <span class="text-[11px] uppercase font-bold tracking-wider text-slate-400 dark:text-slate-500 font-mono">
          {period.label}
        </span>
        <span class="text-base sm:text-lg font-semibold font-mono tabular-nums text-slate-800 dark:text-slate-200 mt-0.5">
          {formatRain(period.total, unit)}
        </span>
        <div class="relative w-full bg-slate-100 dark:bg-slate-800 rounded-full h-1.5 mt-1.5 overflow-hidden">
          {#if period.bar.baseClass}
            <div class="absolute inset-0 {period.bar.baseClass}"></div>
          {/if}
          <div
            class="relative z-10 {period.bar.fillClass} h-full rounded-full transition-all duration-300"
            style="width: {period.bar.fillWidth}%"
          ></div>
        </div>
        <span class="text-[10px] font-mono text-slate-400 dark:text-slate-500 mt-1 truncate">
          {period.bar.pct}% of {formatRain(period.normal, unit)} avg
        </span>
      </div>
    {/each}
  </div>
</div>
