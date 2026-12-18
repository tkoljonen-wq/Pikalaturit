import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "../supabase";
import type { LatestStationStatus } from "../types";
import { formatAge, formatNumber, formatPercent, formatTime, freshness } from "../lib/format";
import { fetchStatusFeed, liveWatchedStations } from "../lib/live";

type LocBrief = {
  id: string;
  name: string | null;
  city: string | null;
  operator_name: string | null;
  max_power_kw: number | null;
  fast_evse_count: number | null;
};

type WatchRow = {
  id: number;
  location_id: string;
  display_name: string | null;
  locations: LocBrief | null;
};

const DOT_LABEL = { ok: "Tuore", stale: "Vanhenemassa", old: "Vanhaa" } as const;

/** Poistaa merkit jotka rikkovat PostgREST .or()-suotimen. */
function sanitize(q: string): string {
  return q.replace(/[,()%*]/g, " ").trim();
}

function StationStatus({ st }: { st: LatestStationStatus | undefined }) {
  if (!st) return <div className="muted">Ei tilatietoa.</div>;
  const fresh = freshness(st.data_age_seconds);
  return (
    <div className="station-status">
      <span className="ss-main">
        <strong style={{ color: "var(--green)" }}>
          {formatNumber(st.fast_available)}
        </strong>
        {" / "}
        {formatNumber(st.fast_total)} vapaana
      </span>
      <span className="muted">
        {formatNumber(st.fast_charging)} latauksessa · {formatPercent(st.occupancy_percent)}
      </span>
      <span className="badge" title={DOT_LABEL[fresh]}>
        <span className={`dot dot-${fresh}`} />
        {formatAge(st.data_age_seconds)}
      </span>
    </div>
  );
}

export function Seuranta() {
  const [items, setItems] = useState<WatchRow[]>([]);
  const [statuses, setStatuses] = useState<Record<string, LatestStationStatus>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const [query, setQuery] = useState("");
  const [operator, setOperator] = useState(""); // "" = kaikki operaattorit
  const [operators, setOperators] = useState<{ name: string; count: number }[]>([]);
  const [results, setResults] = useState<LocBrief[]>([]);
  const [searching, setSearching] = useState(false);

  const [refreshing, setRefreshing] = useState(false);
  const [liveAt, setLiveAt] = useState<string | null>(null);
  const [liveErr, setLiveErr] = useState(false);

  // Raahaus-järjestäminen (pointer-eventit → toimii myös kosketuksella).
  const [dragId, setDragId] = useState<number | null>(null);
  const dragIndexRef = useRef<number | null>(null);
  const cardRefs = useRef<(HTMLDivElement | null)[]>([]);
  const itemsRef = useRef<WatchRow[]>([]);
  itemsRef.current = items;

  const load = useCallback(async () => {
    // Älä ylikirjoita paikallista järjestystä kesken raahauksen.
    if (dragIndexRef.current !== null) return;
    const { data: wl, error: wlErr } = await supabase
      .from("watchlist")
      .select(
        "id, location_id, display_name, locations(id, name, city, operator_name, max_power_kw, fast_evse_count)"
      )
      .order("sort_order", { ascending: true, nullsFirst: false })
      .order("created_at", { ascending: true });
    if (wlErr) {
      setError(true);
      setLoading(false);
      return;
    }
    const rows = (wl ?? []).map((r) => ({
      ...r,
      // Supabase upottaa to-one-suhteen objektina (tyypitys voi olla taulukko).
      locations: Array.isArray(r.locations) ? r.locations[0] ?? null : r.locations,
    })) as WatchRow[];
    setItems(rows);

    const ids = rows.map((r) => r.location_id);
    if (ids.length) {
      const { data: st } = await supabase
        .from("latest_station_status")
        .select("*")
        .in("location_id", ids);
      const map: Record<string, LatestStationStatus> = {};
      for (const s of (st ?? []) as LatestStationStatus[]) map[s.location_id] = s;
      setStatuses(map);
    } else {
      setStatuses({});
    }
    setError(false);
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 30_000); // päivitä 30 s välein kun auki
    return () => clearInterval(t);
  }, [load]);

  // Operaattorivalikko: aktiivisten pikalaturiasemien operaattorit asemamäärineen.
  // ~1300 riviä → haetaan sivuttain (PostgREST palauttaa kerralla enintään 1000).
  useEffect(() => {
    (async () => {
      // Avain pienaakkosina: AFIR:ssa sama operaattori voi esiintyä eri
      // kirjainkoolla (esim. "Neste MY" / "Neste My") → yksi valinta, jonka
      // nimeksi yleisin kirjoitusasu.
      const counts = new Map<string, Map<string, number>>();
      for (let from = 0; from <= 20000; from += 1000) {
        const { data, error: e } = await supabase
          .from("locations")
          .select("operator_name")
          .eq("is_active", true)
          .gt("fast_evse_count", 0)
          .not("operator_name", "is", null)
          .order("id", { ascending: true })
          .range(from, from + 999);
        if (e || !data?.length) break;
        for (const r of data) {
          const n = r.operator_name as string;
          const key = n.toLowerCase();
          const variants = counts.get(key) ?? new Map<string, number>();
          variants.set(n, (variants.get(n) ?? 0) + 1);
          counts.set(key, variants);
        }
        if (data.length < 1000) break;
      }
      setOperators(
        [...counts.values()]
          .map((variants) => {
            const sorted = [...variants].sort((a, b) => b[1] - a[1]);
            return { name: sorted[0]![0], count: sorted.reduce((s, [, c]) => s + c, 0) };
          })
          .sort((a, b) => a.name.localeCompare(b.name, "fi"))
      );
    })();
  }, []);

  // Asemahaku (debounce). Vain pikalaturiasemat. Valittu operaattori rajaa
  // tuloksia; pelkällä operaattorivalinnalla listataan sen kaikki asemat.
  const q = sanitize(query);
  const showResults = operator !== "" || q.length >= 2;
  useEffect(() => {
    const hasQ = q.length >= 2;
    if (!hasQ && !operator) {
      setResults([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    let cancelled = false;
    const t = setTimeout(async () => {
      let req = supabase
        .from("locations")
        .select("id, name, city, operator_name, max_power_kw, fast_evse_count")
        .eq("is_active", true)
        .gt("fast_evse_count", 0);
      // ilike ilman %-merkkejä = kirjainkoosta riippumaton täsmähaku
      // (kattaa kaikki kirjoitusasut, ks. operaattorivalikko yllä).
      if (operator) req = req.ilike("operator_name", operator.replace(/[\\%_]/g, "\\$&"));
      if (hasQ) {
        req = req.or(
          operator
            ? `name.ilike.%${q}%,city.ilike.%${q}%`
            : `name.ilike.%${q}%,city.ilike.%${q}%,operator_name.ilike.%${q}%`
        );
      }
      // Operaattorin asemat aakkosjärjestyksessä paikkakunnittain, vapaa haku
      // suurimmat asemat ensin.
      req = operator
        ? req.order("city", { ascending: true }).order("name", { ascending: true })
        : req.order("fast_evse_count", { ascending: false });
      const { data } = await req.limit(operator ? 500 : 60);
      if (cancelled) return;
      setResults((data ?? []) as LocBrief[]);
      setSearching(false);
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [q, operator]);

  async function add(loc: LocBrief) {
    // user_id täyttyy DB:n defaultista (auth.uid()); RLS sallii vain omistajalle.
    const { error: insErr } = await supabase
      .from("watchlist")
      .insert({ location_id: loc.id });
    // unique-rikkomus = jo seurannassa → ei virheilmoitusta.
    if (insErr && !insErr.message.toLowerCase().includes("duplicate")) {
      setError(true);
      return;
    }
    // Operaattorisuodatuksessa lista jää auki, jotta voi lisätä useamman aseman.
    if (!operator) {
      setQuery("");
      setResults([]);
    }
    await load();
  }

  async function remove(id: number, name: string | number) {
    if (!window.confirm(`Poistetaanko ${name} seurannasta?`)) return;
    await supabase.from("watchlist").delete().eq("id", id);
    await load();
  }

  // "Hae nyt": tuore tila suoraan Digitrafficista, ohittaa collectorin viiveen.
  async function refreshNow() {
    const ids = items.map((i) => i.location_id);
    if (!ids.length) return;
    setRefreshing(true);
    setLiveErr(false);
    try {
      const feed = await fetchStatusFeed();
      const live = await liveWatchedStations(ids, feed);
      setStatuses((prev) => {
        const next = { ...prev };
        for (const [loc, s] of live) {
          next[loc] = { ...next[loc], location_id: loc, ...s } as LatestStationStatus;
        }
        return next;
      });
      setLiveAt(new Date().toISOString());
    } catch {
      setLiveErr(true);
    } finally {
      setRefreshing(false);
    }
  }

  // Tallentaa nykyisen järjestyksen sort_order-kenttään (0..n-1).
  async function persistOrder() {
    const rows = itemsRef.current;
    await Promise.all(
      rows.map((r, i) =>
        supabase.from("watchlist").update({ sort_order: i }).eq("id", r.id)
      )
    ).catch(() => {
      /* tallennus epäonnistui — seuraava lataus palauttaa DB-järjestyksen */
    });
  }

  /** Kortin pystykeskikohtien perusteella: mihin indeksiin raahattava kuuluu. */
  function indexFromY(y: number): number {
    const els = cardRefs.current;
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (y < r.top + r.height / 2) return i;
    }
    return Math.max(0, els.length - 1);
  }

  function onDragStart(e: React.PointerEvent, index: number) {
    const it = items[index];
    if (!it) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragIndexRef.current = index;
    setDragId(it.id);
  }

  function onDragMove(e: React.PointerEvent) {
    const from = dragIndexRef.current;
    if (from === null) return;
    e.preventDefault();
    const target = indexFromY(e.clientY);
    if (target === from) return;
    setItems((prev) => {
      const arr = [...prev];
      const [moved] = arr.splice(from, 1);
      if (!moved) return prev;
      arr.splice(target, 0, moved);
      return arr;
    });
    dragIndexRef.current = target;
  }

  function onDragEnd(e: React.PointerEvent) {
    if (dragIndexRef.current === null) return;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      /* capture jo vapautettu */
    }
    dragIndexRef.current = null;
    setDragId(null);
    void persistOrder();
  }

  const watched = new Set(items.map((i) => i.location_id));

  return (
    <>
      <div className="search-box">
        <select
          aria-label="Operaattori"
          value={operator}
          onChange={(e) => setOperator(e.target.value)}
        >
          <option value="">Kaikki operaattorit</option>
          {operators.map((o) => (
            <option key={o.name} value={o.name}>
              {o.name} ({o.count})
            </option>
          ))}
        </select>
        <input
          type="text"
          placeholder={
            operator
              ? "Rajaa nimellä tai paikkakunnalla…"
              : "Hae asemaa, paikkakuntaa tai operaattoria…"
          }
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          autoCorrect="off"
          autoCapitalize="off"
        />
      </div>

      {items.length > 0 && (
        <div className="refresh-row">
          <button className="refresh-btn" onClick={refreshNow} disabled={refreshing}>
            {refreshing ? "Haetaan…" : "🔄 Hae nyt"}
          </button>
          {liveErr ? (
            <span className="muted" style={{ color: "var(--yellow)" }}>
              Suorahaku epäonnistui.
            </span>
          ) : liveAt ? (
            <span className="muted">Suora haku klo {formatTime(liveAt)}</span>
          ) : null}
        </div>
      )}

      {showResults && (
        <div className="card search-results">
          {searching && <div className="muted rr-info">Haetaan…</div>}
          {!searching && results.length === 0 && (
            <div className="muted rr-info">Ei osumia.</div>
          )}
          {!searching && operator && results.length > 0 && (
            <div className="muted rr-info">{results.length} asemaa</div>
          )}
          {results.map((r) => {
            const already = watched.has(r.id);
            return (
              <button
                key={r.id}
                className="result-row"
                disabled={already}
                onClick={() => add(r)}
              >
                <span className="rr-text">
                  <span className="rr-name">{r.name ?? "Nimetön asema"}</span>
                  <span className="muted">
                    {[r.city, r.operator_name].filter(Boolean).join(" · ") || "–"}
                    {r.fast_evse_count ? ` · ${r.fast_evse_count} pikalaturia` : ""}
                  </span>
                </span>
                <span className="rr-add">{already ? "✓" : "+"}</span>
              </button>
            );
          })}
        </div>
      )}

      {loading ? (
        <div className="center-msg">Ladataan…</div>
      ) : error ? (
        <div className="center-msg">Datan haku epäonnistui.</div>
      ) : items.length === 0 ? (
        <div className="center-msg">
          <p>Ei seurattavia asemia.</p>
          <p className="muted">Hae asema yltä ja lisää se seurantaan.</p>
        </div>
      ) : (
        items.map((it, idx) => {
          const loc = it.locations;
          const title = it.display_name ?? loc?.name ?? it.location_id;
          return (
            <div
              key={it.id}
              ref={(el) => {
                cardRefs.current[idx] = el;
              }}
              className={`card station-card${dragId === it.id ? " dragging" : ""}`}
            >
              <div className="row-between">
                <div className="st-left">
                  <span
                    className="drag-handle"
                    aria-label="Raahaa järjestääksesi"
                    role="button"
                    onPointerDown={(e) => onDragStart(e, idx)}
                    onPointerMove={onDragMove}
                    onPointerUp={onDragEnd}
                    onPointerCancel={onDragEnd}
                  >
                    ⠿
                  </span>
                  <div className="station-title">
                    <div className="st-name">{title}</div>
                    <div className="muted">
                      {[loc?.city, loc?.operator_name].filter(Boolean).join(" · ") || "–"}
                    </div>
                  </div>
                </div>
                <button
                  className="icon-btn"
                  aria-label="Poista seurannasta"
                  onClick={() => remove(it.id, title)}
                >
                  ✕
                </button>
              </div>
              <StationStatus st={statuses[it.location_id]} />
            </div>
          );
        })
      )}

      <div className="source">
        Lähde: Fintraffic / Digitraffic, CC BY 4.0. Dataa on aggregoitu ja käsitelty
        sovelluksessa.
      </div>
    </>
  );
}
