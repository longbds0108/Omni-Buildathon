import { Link } from "react-router-dom";
import type { Address } from "viem";
import { fmtClock, fmtCol, fmtMusd, fmtPct, fmtPrice, shortHex } from "../lib/format";
import { manifest } from "../lib/manifest";
import type { AccountRow, Liquidation, LoopSample } from "../lib/sim";
import { actions, setFocus, useSim } from "../lib/store";
import { Card, Empty, Pill, Row, TxHash, useNotify } from "./ui";

const lc = (s: string) => s.toLowerCase();

/* ───────── Same crash, two loans ───────── */

type Fate = { tone: "ok" | "warn" | "bad" | "muted"; text: string };

function fateOf(a: AccountRow | undefined, liq: Liquidation | undefined): Fate {
  if (liq && (!a || !a.open)) return { tone: "bad", text: `Liquidated at ${fmtPrice(liq.priceE6)}` };
  if (!a || !a.open) return { tone: "muted", text: "No open loan" };
  if (a.liquidatable) return { tone: "bad", text: "Liquidatable now" };
  if (a.ratioBps !== null && a.ratioBps < 15_000n) return { tone: "warn", text: "Under 150%" };
  return { tone: "ok", text: a.enabled ? "Protected" : "Safe for now" };
}

function LoanColumn({ label, address, protectedLoan }: { label: string; address: string; protectedLoan: boolean }) {
  const s = useSim();
  const a = s.accounts?.find((x) => lc(x.address) === lc(address));
  const liq = [...(s.liquidations ?? [])].reverse().find((l) => lc(l.borrower) === lc(address));
  const fate = fateOf(a, liq);
  const repaid = s.events.filter((e) => e.name === "AutoRepaid" && e.fields.some(([k, v]) => k === "borrower" && lc(v) === lc(address))).length;
  return (
    <div className={`vs__col vs__col--${fate.tone}`}>
      <div className="vs__head">
        <span className="vs__label">{label}</span>
        <Pill tone={fate.tone}>{fate.text}</Pill>
      </div>
      <p className="vs__ratio mono">{a?.open ? fmtPct(a.ratioBps) : liq ? "closed" : "—"}</p>
      <div className="kvs">
        {a?.open ? (
          <>
            <Row k="Debt" v={`${fmtMusd(a.debtE6)} mUSD`} />
            <Row k="Collateral" v={`${fmtCol(a.collateralE18)} mCOL`} />
            <Row k="Protection" v={a.enabled ? `on at ${fmtPrice(a.triggerE6)}` : "off"} />
            <Row k="Reserve" v={`${fmtMusd(a.reserveE6)} mUSD`} />
          </>
        ) : liq ? (
          <>
            <Row k="Debt repaid by liquidator" v={`${fmtMusd(liq.debtE6)} mUSD`} />
            <Row k="Collateral taken (debt + 5%)" v={`${fmtCol(liq.seizedE18)} mCOL`} />
            <Row k="Collateral returned" v={`${fmtCol(liq.returnedE18)} mCOL`} />
            <Row k="Transaction" v={<TxHash hash={liq.tx} chain="base" />} />
          </>
        ) : (
          <Row k="Loan" v="none yet" />
        )}
        {protectedLoan && <Row k="Automatic repays" v={String(repaid)} />}
      </div>
      <button className="linkish" onClick={() => setFocus(address as Address)}>
        View this loan ({shortHex(address)}) →
      </button>
    </div>
  );
}

/** The demo's point: two identical loans, one crash. Protection repays one back to 150%; the other is liquidated. */
export function Comparison() {
  const demo = manifest?.demo;
  if (!demo?.unprotected) return null;
  return (
    <Card title="Same crash, two loans" note="Both opened with 1 mCOL against 1,000 mUSD. Only one turned protection on.">
      <div className="vs">
        <LoanColumn label="With xlmflow" address={demo.protected} protectedLoan />
        <LoanColumn label="Without protection" address={demo.unprotected} protectedLoan={false} />
      </div>
      <p className="fine">
        Under 120% anyone may liquidate a loan: they repay the whole debt and take collateral worth the debt plus 5%. The protected loan is repaid from its own reserve back to 150% within seconds of the price update, so it never sits under 120% long enough to be taken.
      </p>
    </Card>
  );
}

/* ───────── Latency over every loop ───────── */

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const pct = (xs: number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};

export function latencySummary(loops: LoopSample[]) {
  const secs = loops.map((l) => l.seconds);
  const blocks = loops.map((l) => l.blocks);
  return {
    n: loops.length,
    medianS: median(secs),
    p90S: pct(secs, 90),
    maxS: secs.length ? Math.max(...secs) : null,
    medianBlocks: median(blocks),
    minBlocks: blocks.length ? Math.min(...blocks) : null,
    maxBlocks: blocks.length ? Math.max(...blocks) : null,
  };
}

export function LatencyStats({ limit = 12 }: { limit?: number }) {
  const s = useSim();
  const loops = [...(s.loops ?? [])].sort((a, b) => a.origin.block - b.origin.block);
  const sum = latencySummary(loops);
  return (
    <Card
      title="Latency over every loop"
      note="Each row is one callback transaction: price update on Base Sepolia → ReactiveRepay on Lasna → callback on Base Sepolia. Both ends are Base Sepolia blocks, so one clock."
      actions={<Pill tone="brand">{sum.n} loops</Pill>}
    >
      {sum.n ? (
        <>
          <div className="lat">
            <div>
              <span className="label">Median</span>
              <strong className="mono">{sum.medianS} s</strong>
              <span className="dim mono">{sum.medianBlocks} blocks</span>
            </div>
            <div>
              <span className="label">90th percentile</span>
              <strong className="mono">{sum.p90S} s</strong>
            </div>
            <div>
              <span className="label">Worst</span>
              <strong className="mono">{sum.maxS} s</strong>
              <span className="dim mono">{sum.maxBlocks} blocks</span>
            </div>
            <div>
              <span className="label">Best</span>
              <strong className="mono">{sum.minBlocks} blocks</strong>
              <span className="dim mono">≈{((sum.minBlocks ?? 0) * 0.2).toFixed(1)} s</span>
            </div>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Version</th>
                  <th className="right">Price</th>
                  <th className="right">Loans</th>
                  <th className="right">Seconds</th>
                  <th className="right">Blocks</th>
                  <th>Origin</th>
                  <th>Callback</th>
                </tr>
              </thead>
              <tbody>
                {[...loops].reverse().slice(0, limit).map((l) => (
                  <tr key={l.callback.tx}>
                    <td className="mono">
                      <Link to={`/execution/${l.version}`}>v{l.version}</Link>
                    </td>
                    <td className="mono right">{fmtPrice(l.priceE6)}</td>
                    <td className="mono right">{l.repaid}/{l.borrowers} repaid</td>
                    <td className="mono right">{l.seconds} s</td>
                    <td className="mono right">{l.blocks}</td>
                    <td><TxHash hash={l.origin.tx} chain="base" /></td>
                    <td><TxHash hash={l.callback.tx} chain="base" /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="fine">Block timestamps count whole seconds, so the block distance is the finer measure (Base Sepolia makes a block about every 0.2 s).</p>
        </>
      ) : (
        <Empty title="No loop has landed yet" body="Push a price at or under a protected loan's trigger." />
      )}
    </Card>
  );
}

/* ───────── Open loans and liquidations ───────── */

export function OpenLoans() {
  const s = useSim();
  const notify = useNotify();
  const rows = (s.accounts ?? []).filter((a) => a.open).sort((a, b) => Number((a.ratioBps ?? 10n ** 9n) - (b.ratioBps ?? 10n ** 9n)));
  const label = (a: string) =>
    lc(a) === lc(manifest?.demo?.protected ?? "") ? "demo · protected" : lc(a) === lc(manifest?.demo?.unprotected ?? "") ? "demo · unprotected" : null;
  return (
    <Card title="Open loans" note="Every open loan in the vault, lowest ratio first. Under 120% anyone can liquidate.">
      {rows.length ? (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Borrower</th>
                <th className="right">Ratio</th>
                <th className="right">Debt</th>
                <th>Protection</th>
                <th className="right">Reserve</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((a) => (
                <tr key={a.address}>
                  <td>
                    <button className="linkish mono" onClick={() => setFocus(a.address as Address)}>
                      {shortHex(a.address)}
                    </button>{" "}
                    {label(a.address) && <span className="dim">{label(a.address)}</span>}
                  </td>
                  <td className={`mono right ${a.liquidatable ? "bad-t" : ""}`}>{fmtPct(a.ratioBps)}</td>
                  <td className="mono right">{fmtMusd(a.debtE6)}</td>
                  <td>{a.enabled ? <Pill tone="ok">{`on · ${fmtPrice(a.triggerE6)}`}</Pill> : <Pill tone="muted">off</Pill>}</td>
                  <td className="mono right">{fmtMusd(a.reserveE6)}</td>
                  <td className="right">
                    {a.liquidatable ? (
                      <button className="btn btn--primary btn--sm" onClick={() => notify(actions.liquidate(a.address as Address))}>
                        Liquidate
                      </button>
                    ) : (
                      <span className="dim">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty title="No open loans" body="Open one on the Position page." />
      )}
      {(s.liquidations ?? []).length > 0 && (
        <>
          <h3 className="sub">Liquidations</h3>
          <ul className="feed">
            {[...(s.liquidations ?? [])].reverse().map((l) => (
              <li key={l.tx}>
                <span className="feed__name">Liquidated</span>
                <span className="dim mono">{fmtClock(l.ts)}</span>
                <span className="feed__body">
                  {shortHex(l.borrower)} at {fmtPrice(l.priceE6)}: {fmtMusd(l.debtE6)} mUSD repaid by {shortHex(l.liquidator)}, {fmtCol(l.seizedE18)} mCOL taken, {fmtCol(l.returnedE18)} mCOL returned
                </span>
                <TxHash hash={l.tx} chain="base" />
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}
