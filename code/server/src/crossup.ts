// Read-only cross-up statistics over the full continuous 5-minute bar
// sequence, with session-forced breakdowns. This module is pure: it
// never writes to the database and never mutates its input bars.
//
// Caliber (fixed by the analysis request):
// - Bars are one continuous sequence: MA5/MA10/MA20 on 5m closes do
//   not reset across trading days or sessions.
// - MAXMA[i] = max(MA5[i], MA10[i], MA20[i]), each MA including bar
//   i's own close; MAXMA is first defined at index 19.
// - Sessions are split by the bar's Asia/Taipei start time: day
//   session 08:45-13:40 (key D+date), night session 15:00-04:55
//   across midnight (evening key N+date, early morning N+previous
//   date, so midnight does not cut the night session). Adjacent bars
//   with different session keys are a session boundary. Bars outside
//   those windows are anomalies and form their own session.
// - Duplicate session copies: on typhoon-closure days the same night
//   session is stored again under the next trading day, so in
//   sequence order its timestamps repeat (time goes backwards) under
//   the same session key. A bar whose timestamp does not advance past
//   the previous bar's also starts a new session instance, so each
//   stored copy is its own session and a signal cannot "break" inside
//   the replayed copy of the same session.
// - A signal bar i needs MAXMA[i] and MAXMA[i-1] defined (so i >= 20)
//   with close[i] > MAXMA[i] and close[i-1] < MAXMA[i-1] (strict),
//   and bars i-1 and i in the same session; a session's first bar can
//   never be a signal. Bars meeting the price conditions but with
//   i-1 in the previous session are counted separately as
//   excludedCrossSessionSignals.
// - The break bar j is the first bar after i in the same session with
//   close[j] < MAXMA[j] (strict; equality is not a break): a true
//   breakdown. If the session ends first, the breakdown is forced at
//   the session end: j is the next session's first bar index (a
//   virtual break bar), or the total bar count at the data end.
//   Duration = j - i (a signal on the session's last bar lasts 1).
//   Every signal therefore completes; censored is always 0.
// - Range high = max high over bars i..j-1 inclusive; gain% =
//   (rangeHigh / close[i] - 1) * 100.
// - Percentiles are linear interpolation (type 7). Bin shares use
//   completed signals as the denominator.
// - Sensitivity variant: the night session is also cut at midnight
//   (evening and early morning are different sessions); everything
//   else is identical.
// - Second gain variant (exitCloseGainPct): same signals, sessions,
//   breakdowns and durations; the gain uses the breakdown bar's
//   close instead of the range high: (close_exit / close_signal - 1)
//   * 100, which can be negative. For a true breakdown close_exit is
//   the first close<MAXMA bar's close; for a forced breakdown it is
//   the session's last bar's close (not the next session's first
//   bar), so a signal on the session's last bar gains exactly 0%.
// - Delayed-entry variant (delayedEntry): an ex-ante executable
//   "hold confirmation" filter, avoiding lookahead from grouping by
//   realized duration. For delay d = 0..5, a signal at bar i is
//   retained iff bars i..i+d are all in the same session with no
//   close<MAXMA (equality is not a break), and entry is at bar i+d's
//   close. With j the breakdown index above (true break bar, or
//   session-end-exclusive), bars i..j-1 are exactly the non-break
//   in-session bars, so retention is durationBars > d. Exit is the
//   same breakdown close as exitCloseGainPct (first close<MAXMA
//   after entry, else the session's last close; entry on the
//   session's last bar gains exactly 0 and is counted in
//   entryAtSessionEndCount). Exit gain% = (close_exit/close_entry
//   - 1) * 100; d = 0 therefore reproduces exitCloseGainPct exactly.
//   contributionPerOriginalSignalPctPoints = sum of retained exit
//   gains / original signal count (percentage points; a filter
//   trade-off yardstick, not a portfolio return). Ceiling gain% =
//   (max high over bars i+d+1..j-1 / close_entry - 1) * 100, 0 when
//   that range is empty; it excludes the entry bar's own high (which
//   may precede the entry close) and, for a true breakdown, the
//   break bar's high, while for a forced breakdown it includes the
//   session's last bar. No transaction costs or slippage anywhere.
// - Trailing-stop exit variant (trailingExit): every signal is an
//   independent episode entered at the signal bar's close (episodes
//   may overlap; no position exclusivity). Peak starts at the entry
//   price (the signal bar's own high does NOT count) and the stop
//   price is peak * (1 - d) for d = 0.05/0.10/0.15/0.20/0.30/0.50%.
//   Conservative intrabar caliber: on each bar after the signal bar
//   in the same session, first test the stop from the peak through
//   the previous bar (low <= stop exits at min(stop, open), so a
//   gap through the stop exits at the open); only if not triggered
//   does the bar's high raise the peak, so a same-bar spike-and-
//   fade never triggers. Variant A is pure trailing stop (MAXMA
//   breakdown ignored); variant B exits at whichever comes first
//   of the trailing stop (intraday, tested first on a bar) and a
//   close below MAXMA (that bar's close). If neither triggers by
//   the session's last bar, exit is forced at that bar's close
//   (variant B counts a last-bar close below MAXMA as a MAXMA
//   break, not forced); a signal on the session's last bar gains
//   0% with 0 holding bars. Holding bars = exit bar index - signal
//   bar index. Gain% = (exit/entry - 1) * 100 gross; netMeanAfter-
//   CostPct subtracts a flat 0.03% round-trip cost from the mean.
//   Optimistic sensitivity (all d, both variants): the bar's high
//   raises the peak before the low is tested against the new stop;
//   exit price is the new stop, except a gap through the previous
//   peak's stop (open <= old stop) exits at the open.
// - Exact duration distribution (durationExact): per-bar counts,
//   shares and cumulative shares for durationBars = 1..max over the
//   same session-forced events, reconciling with the binned
//   durationBars distribution.
// - 60-minute duration distribution (duration60m): the identical
//   caliber over the full continuous 60m bar sequence (bars_60m):
//   MA5/MA10/MA20 on 60m closes, MAXMA including the bar's own
//   close, 20-bar warm-up, MA never resets across sessions; signal
//   close_i > MAXMA_i with close_{i-1} < MAXMA_{i-1} in the same
//   session; break at the first same-session close_j < MAXMA_j,
//   forced at the session end otherwise; duration = j - i. The
//   same session windows apply: a full day session is the 5 bars
//   starting 08:45/09:45/10:45/11:45/12:45 and a full night
//   session the 14 hourly bars starting 15:00 through next-day
//   04:00 (across midnight, one session), including the same
//   duplicate-session-copy handling. Only the duration
//   distribution is reported for 60m (no gain variants).
// - Previous-60m entry filter (filter60m): the identical 5m
//   signals/events, additionally requiring the previous completed
//   60m bar to close above its own MAXMA60 (MA5/MA10/MA20 on 60m
//   closes, max, including that bar's own close, 20-bar warm-up,
//   MA never resets). "Previous 60m bar" is the 60m bar before
//   the 60m interval containing the signal 5m bar (never the
//   still-forming containing bar), so a signal in a session's
//   first 60m interval uses the previous session's last 60m bar.
//   Alignment uses the stored bucket key s when present on every
//   bar (s = epochDay(trading day) * 1140 + session minute
//   offset; the containing 60m bucket is floor(s5 / 60) * 60,
//   exact because 1140 is divisible by 60, and duplicate session
//   copies stay distinct through their trading day), falling back
//   to timestamp alignment (containing interval [ts60, ts60+60m))
//   when s is absent. Alignment validation counts check by
//   timestamp that the containing interval really contains the
//   signal start and that the previous interval ends at or
//   before it. Signals whose previous 60m bar is missing or
//   still in the 20-bar warm-up are warm-up-excluded (neither
//   retained nor condition-failed). Sensitivities: sameSession
//   (previous 60m bar in the same session instance as the
//   containing bar, excluding session-first-interval signals)
//   and twoConsecutive (the bar before the previous 60m bar also
//   closes above its MAXMA60).
// - Previous-60m strata (prev60mStrata): the identical 5m events
//   and previous-60m alignment/warm-up exclusion as filter60m,
//   classified by that previous bar's close against its own
//   MINMA60/MAXMA60 band (belowMin / inBand including both
//   boundaries / aboveMax) and by the signed distance
//   r = close / MAXMA60 - 1 in six bins (r < -1%, [-1%, -0.5%),
//   [-0.5%, -0.2%), [-0.2%, 0], (0, +0.2%], r > +0.2%). Each
//   stratum reports duration, range-high gain and breakdown-close
//   gain statistics over the same session-forced events, so
//   aboveMax reconciles with filter60m.retained and
//   belowMin + inBand with filter60m.filteredOut.
// - Previous-60m MINMA filter (filter60mMinma) and band split
//   (filter60mBands): identical alignment, warm-up exclusion and
//   events, with the entry condition relaxed to previous 60m
//   close > MINMA60 (strict; warm-up counts as not retained).
//   Bands split classified signals into close > MAXMA60,
//   MINMA60 < close <= MAXMA60, and close <= MINMA60 (note the
//   MINMA60 boundary belongs to the last band here, unlike
//   prev60mStrata.inBand), so aboveMax + betweenMinMax equals
//   filter60mMinma.retained and belowOrEqualMin equals its
//   condition-failed group.
// - Next-bar break probability on 60m (nextBarBreak60m): three
//   candidate calibers over the full continuous 60m sequence
//   (MAXMA including each bar's own close, MA never resets,
//   20-bar warm-up): A crossUpSignal = close_i > MAXMA_i with
//   close_{i-1} < MAXMA_{i-1} in the same session (identical to
//   the duration60m signal); B allAboveMaxma = every bar with
//   close_i > MAXMA_i regardless of the previous bar; C
//   consecutiveAboveMaxma = close_i > MAXMA_i and
//   close_{i-1} > MAXMA_{i-1} (the previous bar is not required
//   to be in the same session; only the next bar is). The next
//   bar must be in the same session: a candidate on a session's
//   last bar (including the data's last bar) is excluded from
//   the denominator and reported as excludedSessionEndCount, so
//   denominator + excludedSessionEndCount = totalCandidates.
//   Next-bar break = close_{i+1} < MAXMA_{i+1}; no break =
//   close_{i+1} >= MAXMA_{i+1} (equality is not a break). For A
//   the duration60m durationBars = 1 events are also split into
//   true next-bar breaks vs session-end forced breaks, which
//   reconcile exactly with A's nextBarBreak count and
//   excludedSessionEndCount.
// - 60m strategy backtest (strategy60mMa10Exit): enter at the
//   close of a 60m cross-up signal bar (close_i > MAXMA_i and
//   close_{i-1} < MAXMA_{i-1}, same session, exactly the
//   duration60m signal; MAXMA/MINMA from MA5/MA10/MA20 including
//   each bar's own close, 20-bar warm-up, MA never resets). One
//   position at a time per variant: signals while holding are
//   ignored, and after an exit the next entry needs a fresh
//   cross-up signal on a later bar (no same-bar re-entry after
//   an intraday stop exit). Positions may be held across
//   day/night sessions and trading days; there is no forced
//   session-end exit. Three variants share the take-profit exit
//   (first bar after entry whose close < its own MA10, exiting
//   at that close; equality is not an exit) and differ only in
//   the fixed stop: A = entry bar's MINMA, B = entry bar's
//   MAXMA, C = no stop. The stop is tested on every bar after
//   the entry bar (low <= stop exits at min(stop, open), so a
//   gap through the stop exits at the open) and takes priority
//   over the same bar's MA10 close test. A position still open
//   at the data end is settled at the last bar's close
//   (endOfData, counted in the trade statistics and reported as
//   openAtEndCount). Gain% = (exit/entry - 1) * 100 gross;
//   netMeanAfterCostPct / netSumAfterCostPctPoints subtract a
//   flat 0.03% round-trip cost per trade. Holding bars = exit
//   bar index - entry bar index. Max drawdown is the largest
//   peak-to-trough decline of the cumulative sum of per-trade
//   gain% in trade order (percentage points, starting peak 0).
// - Variant A robustness (strategy60mMa10ExitRobustness): the
//   identical variant A trades (entry MINMA stop) re-aggregated
//   read-only by entry-bar Asia/Taipei year into fixed eras
//   (2011-2015 / 2016-2020 / 2021-2023 / 2024-2026) and calendar
//   years 2011..2026 (group max drawdown is the peak-to-trough
//   decline of that group's own cumulative gain% in trade order,
//   starting at 0), profit concentration (top 10 / top 20 winning
//   trades' share of the gross sum, and the remainder after
//   dropping the top 10 / top 20), gap-through-stop stop exits
//   (exit price strictly below the stop, i.e. the exit bar opened
//   below it, versus stop exits filled exactly at the stop),
//   entry session (day / night / anomaly by the entry bar's
//   Taipei start time), and cost sensitivity (break-even cost =
//   gross mean; net means at 0.02% / 0.03% / 0.04% per trade).
//   Reconciliation fields check that era / year / entry-session
//   groups sum back to the variant A totals (trades outside the
//   fixed era/year windows, if any, are counted separately).
// - Close-confirmed stop variants (strategy60mMa10ExitCloseStop):
//   identical entry / one-position / cross-session holding /
//   end-of-data settlement as strategy60mMa10Exit, but the fixed
//   stop is confirmed on the close instead of intraday: after the
//   entry bar, the first bar closing strictly below the stop
//   price exits at that close (an intraday low touching the stop
//   with the close recovering above it does not trigger; closing
//   exactly at the stop does not trigger either). Variant B2
//   (main) sets the stop at the entry bar's MAXMA, variant A2
//   (comparison) at the entry bar's MINMA. The shared take-profit
//   exit (first close below that bar's MA10, exit at that close)
//   races the stop bar by bar; when both hold on the same bar the
//   exit is classified as stopLoss. Per-variant statistics match
//   the strategy60mMa10Exit variant shape.
// - Night-only / session-end-exit true re-runs of variant A
//   (strategy60mMa10ExitVariants): the identical variant A rules
//   (entry MINMA intraday stop, MA10 close exit, one position at
//   a time) re-simulated from scratch under three rule changes,
//   NOT ex-post subsets of the variant A trades. nightOnly
//   accepts only signals whose signal bar is in a night session
//   (day signals seen while flat are ignored and counted in
//   ignoredDaySignals; they never occupy the position state, so
//   a later night signal is still accepted; positions may still
//   be held across sessions). sessionEndExit accepts signals in
//   either session but forces an exit at the close of the last
//   bar of the entry signal's session instance if still holding
//   (same-bar priority: intraday stop first, then MA10 close,
//   then session-end forced, so a last bar that also triggers
//   the stop or MA10 is classified by that earlier reason); a
//   signal on a session's last bar is skipped (no holding
//   period) and counted in skippedLastBarSignals only when seen
//   while flat (signals seen while holding never enter anyway
//   and are reported separately as lastBarSignalsWhileHolding /
//   daySignalsWhileHolding, never in the skipped/ignored
//   counts). nightOnlySessionEnd combines both (a flat day
//   signal on a session's last bar counts as an ignored day
//   signal, not a skipped last-bar signal: the night-only
//   filter applies first). baselineA is the same re-simulation
//   with neither rule change and reconciles exactly with
//   strategy60mMa10Exit variant A. Per run: trades, win/loss/
//   zero, gain% mean/median/p10/p90/sum, net of 0.03% cost,
//   max drawdown, mean win/loss, holding bars, exit reasons
//   (stopLoss / ma10Exit / sessionEnd / endOfData), entry
//   session counts, gap-through-stop exits (stop exits filled
//   below the stop, i.e. exit bar open < stop), skipped/ignored
//   signal counts, and a reconciliation block.
// - Variant A / night-only points P&L (strategy60mMa10ExitPoints):
//   the identical variant A trades and the identical nightOnly
//   re-run trades re-aggregated in index points instead of gain%:
//   per-trade points = exit price - entry price (kept fractional,
//   because a stop fill at the entry bar's MINMA need not be an
//   integer; nothing is rounded). Per run: gross sum / mean /
//   median, net sum / mean after a flat 4-point round-trip cost
//   (2 points per side), the 0.03% round-trip cost converted to
//   points per trade (entry price * 0.03%, summed) and the net
//   sum / mean after that converted cost, max drawdown of the
//   cumulative points curve in trade (exit) order for both the
//   gross and the net-of-4-points series (starting peak 0), and
//   largest win / loss plus mean win / loss points with win /
//   loss / zero counts (by gross points sign). Reconciliation
//   fields check trade counts and gain% sums back against
//   strategy60mMa10Exit variant A and
//   strategy60mMa10ExitVariants.nightOnly.
// - Night-only robustness (strategy60mMa10ExitNightOnlyRobustness):
//   the identical nightOnly re-run trades (same
//   simulateStrategy60mVariantA night-only simulation behind
//   strategy60mMa10ExitVariants.nightOnly and
//   strategy60mMa10ExitPoints.nightOnly, never a re-derived
//   approximation) re-aggregated read-only, points-first with a
//   flat 4-point round-trip cost (net points = gross points - 4
//   per trade) and gain% as a secondary check (net % subtracts
//   the flat 0.03% per trade). Win = gross points > 0. The fixed
//   eras (2011-2015, 2016-2020, 2021-2023, 2024-2026) and
//   calendar years 2011..2026 group by the entry bar's
//   Asia/Taipei start year; trades outside the fixed windows are
//   counted separately in reconciliation. Profit concentration
//   ranks trades by gross points descending (ties by entry
//   order): top 5 / 10 / 20 sums and shares of the gross points
//   total, plus the remainder after dropping the top 10; the
//   same concentration is also reported on the gain% basis
//   (concentrationPct: gainPct-ranked top 5 / 10 / 20, the
//   points-ranked top 10 re-expressed in gain%, and the
//   remainder after dropping the gain%-ranked top 10), together
//   with mean entry-price levels (overall / 2017-2019 pooled /
//   2026, with 2026 multiples) and the 2026 points-vs-%
//   divergence (effective entry levels and the counterfactual
//   2026 points at the 2017-2019 mean entry price).
//   Gap-through-stop uses the identical variants test (stop exit
//   filled strictly below the stop, i.e. exit bar open < stop).
//   Drawdown pain is measured on the cumulative net-points curve
//   in trade (exit) order starting at 0: the maximum-drawdown
//   peak (last attainment of the peak value before the trough;
//   the starting 0 counts as a peak with no time), trough,
//   elapsed days and trades between them, and the underwater
//   span until the curve first returns to >= the peak value
//   (unrecovered at the data end is reported with the final
//   cumulative value and shortfall). Longest losing streaks are
//   reported on both the net-points (< 0) and gross-points
//   (< 0) bases, first occurrence on ties. Reconciliation checks
//   era / year sums and the totals back against the existing
//   nightOnly gain% and points statistics.
// - Daily variant A (strategy1dMa10Exit): exactly the 60m
//   variant A rules on the daily sequence (bars_1d) instead:
//   MAXMA/MINMA from daily MA5/MA10/MA20 including each bar's
//   own close, 20-bar warm-up, cross-up signal close entry
//   (close_i > MAXMA_i and close_{i-1} < MAXMA_{i-1}, strict;
//   daily bars have no session split, so no same-session
//   requirement), one position at a time with no same-bar
//   re-entry, fixed stop at the entry bar's MINMA tested
//   intraday on later bars (low <= stop exits at min(stop,
//   open), gap-through exits at the open, stop takes priority
//   over the same bar's MA10 test), take-profit exit at the
//   first later close below that bar's MA10, and end-of-data
//   settlement at the last close. It reuses the identical
//   simulateStrategy60mMa10Exit simulation (all bars in one
//   session) and variant statistics, plus points P&L (exit -
//   entry, fractional, net of a flat 4 points per trade) and
//   drawdowns on the gross/net points and gross/net gain%
//   cumulative curves in trade order from 0. Holding bars are
//   daily bars (exit index - entry index).
// - Same-capital comparison (capitalComparison): the identical
//   daily variant A trades re-aggregated as a 1x-notional equity
//   curve starting at 100 on the first daily close, against buy
//   & hold on the identical continuous-contract daily sequence.
//   Daily returns number barCount - 1: the strategy's entry-day
//   return is exactly -costRate (entry at that close, cost
//   deducted once as a (1 - costRate) multiplier, no price
//   return that day), exposure days from the bar after entry
//   through the exit bar are close-to-close (the stop exit day
//   uses the stop fill min(stop, open) instead of that close),
//   flat days are 0, and an end-of-data open trade is marked to
//   the last close and counted in the trade count. Cost A is
//   4 points / entry price per trade (main), cost B a flat
//   0.03%; buy & hold deducts no cost, so its final multiple is
//   lastClose / firstClose. Per curve: final capital / multiple,
//   total return, CAGR over (last - first trading day calendar
//   days) / 365.25 years, maximum drawdown % (positive
//   magnitude) with peak/trough trading days, annualized
//   volatility (sample sd, ddof=1, * sqrt(252); flat 0-return
//   days included), Sharpe at a 0 risk-free rate, Calmar
//   (CAGR% / max drawdown%), worst/best daily return, and
//   exposure share (exposed return days / return count, with
//   the inclusive holding-bars share as a cross-check). The
//   leveraged curve re-runs cost A with every daily return
//   scaled by a constant leverage L (cost scales with
//   exposure, daily rebalancing), L found by bisection so its
//   maximum drawdown matches buy & hold; no margin call or
//   forced liquidation is simulated.
// - Daily variant A plus symmetric short side
//   (strategy1dLongShort): three independent simulations over
//   bars_1d with the identical daily MAXMA/MINMA/MA10 series.
//   Long is exactly variant A (cross above MAXMA entry at the
//   signal close, fixed stop at the entry bar's MINMA tested
//   intraday, first close below MA10 exits, stop priority on a
//   double trigger, end-of-data settlement). Short is the exact
//   mirror (cross below MINMA entry at the signal close, fixed
//   stop at the entry bar's MAXMA tested intraday on later bars
//   with high >= stop exiting at max(stop, open), first close
//   above MA10 covers, stop priority, end-of-data settlement).
//   Groups: pure long (reconciled against strategy1dMa10Exit),
//   pure short, and a combined single state machine that takes
//   either signal while flat, never reverses or pyramids while
//   holding, and never re-enters on the exit bar; signals that
//   arrive while a position is open (including on the exit bar)
//   are counted as blocked. Gain% / points are signed by side
//   (short gain% = (entry - exit) / entry * 100, short points =
//   entry - exit); net points subtract a flat 4 points per
//   trade. Each group also gets the same-capital 1x-notional
//   daily mark-to-market curve as capitalComparison cost A
//   (entry-day return exactly -4 / entry price, exposure days
//   close-to-close with the stop day at the stop fill, flat
//   days 0; short exposure returns are the negation of the
//   price return, i.e. daily-rebalanced 1x notional). Pure-short
//   eras group by entry trading-day year; combined-vs-pure and
//   combined-vs-long-only differences are reported alongside.
// - Daily exit-line sweep + split exits (dailyExitSweep): seven
//   true re-runs of daily variant A over bars_1d with entry and
//   stop caliber unchanged (cross above MAXMA entry at the
//   signal close, fixed stop at the entry bar's MINMA tested
//   intraday from the next bar, stop priority on a double
//   trigger, no re-entry on the exit bar). Five single-exit
//   variants exit on the first close strictly below MA5 / MA10
//   (baseline) / MA20 / MAXMA / MINMA. Two split variants exit
//   half on the first close below MA10 and the remaining half
//   on the first later (or same-bar) close below MA20 / MINMA,
//   with the same fixed stop protecting the full position
//   before the partial exit and the remaining half after it.
//   Unlike strategy1dMa10Exit, a position still open at the data
//   end is NOT settled into the closed-trade statistics; it is
//   reported separately as openAtEnd (a split trade with only
//   the first half exited likewise stays out of the closed
//   statistics). Points are gross exit-minus-entry (split:
//   weighted by halves), net of a flat 4 points per closed
//   trade (split variants also net of 6). Per variant: win
//   rate, gain% mean/median, gross/net points, net-points max
//   drawdown of the closed-trade cumulative curve from 0,
//   holding median, exit-reason shares, largest trade and the
//   net total without it, era net points by exit year, and
//   give-back from the holding period's highest close / high.
//   The MA10 baseline is reconciled against strategy1dMa10Exit
//   and against the 2026-12-14 cutoff expectation (276 trades,
//   net +23,831 points rounded) by re-running on the bar
//   prefix through that date.
// - Previous-60m lower-wick support (prev60mLowerWickSupport):
//   is the previous completed 60m bar's lower-wick band
//   [prevLow, min(prevOpen, prevClose)] (the band projected onto
//   the current 60m interval's 5m bars in the chart) actually
//   support? Each deduplicated 60m bar is one episode; exact
//   duplicate timestamps in bars_60m / bars_5m (the duplicated
//   night-session copies stored again after closure days) are
//   removed keeping the first bar in sequence order, and the
//   previous bar is the immediate predecessor in that
//   deduplicated sequence (cross-session predecessors included,
//   with same/cross-session split by the existing session-key
//   caliber). Episodes need wick length L = bandTop - prevLow
//   > 0 and at least one 5m bar starting in [episode start,
//   start + 60m). Classification over that window: (a) never
//   touched (every 5m low > bandTop), (b) touched and held
//   (first low <= bandTop, no low < prevLow; equality is not a
//   break), (c) broken (some low < prevLow). Executable
//   variants enter touched episodes at the touch bar's close
//   (flagging entries whose touch bar already broke prevLow)
//   and exit either at the window's last 5m close (version 1)
//   or on a prevLow stop tested only after the entry bar
//   (version 2: later low < prevLow exits at prevLow, or at
//   that bar's open when it gaps below prevLow), net of a flat
//   4-point round-trip cost. A control band shifted down by
//   exactly one L ([prevLow - L, prevLow]) runs the identical
//   classification and version-2 executable rules, so a mere
//   mean-reversion bounce near recent lows shows up in both.
//   Episodes never overlap in holding (at most the episode's
//   own 60m window) but adjacent episodes may enter in
//   sequence; this is independent-episode statistics, not a
//   single-position equity curve. Continuous-contract roll
//   gaps are not adjusted, so cross-session / roll-adjacent
//   readings contain gap components.

export interface CrossUpBar {
  /** Epoch milliseconds of the bar's actual calendar start. */
  ts: number;
  /**
   * Stored bucket key s = epochDay(trading day) * 1140 + session
   * minute offset, when available (the action handler selects it).
   * Used only by the filter60m/prev60mStrata alignment; absent in
   * synthetic tests, which fall back to timestamp alignment.
   */
  s?: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface BarTime {
  epochSec: number;
  taipei: string;
}

export interface BinShare {
  label: string;
  count: number;
  /** Fraction of completed signals, 0..1. */
  share: number;
  /** Same share expressed as a percentage, 0..100. */
  sharePct: number;
}

export interface ThresholdShare {
  count: number;
  share: number;
  sharePct: number;
}

export type BreakdownKind = "trueBreakdown" | "forcedBreakdown";

export interface ExtremeEvent {
  signalIndex: number;
  signalTime: BarTime;
  signalClose: number;
  endKind: BreakdownKind;
  /**
   * True breakdown: the break bar. Forced breakdown: the next
   * session's first bar (virtual break bar), or null when the signal
   * session runs to the end of the data.
   */
  endTime: BarTime | null;
  /** Last bar inside the measured range (bar j-1). */
  rangeEndTime: BarTime;
  durationBars: number;
  rangeHigh: number;
  gainPct: number;
}

export interface SessionSizeStats {
  min: number | null;
  median: number | null;
  max: number | null;
}

export interface SessionValidation {
  /** Session instances in sequence order (duplicate copies counted). */
  sessionCount: number;
  daySessionCount: number;
  nightSessionCount: number;
  anomalySessionCount: number;
  barsPerSession: SessionSizeStats;
  dayBarsPerSession: SessionSizeStats;
  nightBarsPerSession: SessionSizeStats;
  /** Bars whose Taipei start time is outside the day/night windows. */
  anomalyBarCount: number;
  anomalyTimeRange: { first: BarTime; last: BarTime } | null;
  /**
   * Extra session instances created because timestamps went backwards
   * under the same session key (the same night session stored again
   * under a later trading day after a closure day).
   */
  duplicateSessionCopies: number;
  classification: string;
}

export interface SpecificEvent {
  requestedTime: string;
  /** Bars in the data with exactly the requested start time. */
  occurrences: number;
  found: boolean;
  isSignal: boolean;
  /** Why it is not a signal (or not found); null when it is one. */
  reason: string | null;
  signalClose: number | null;
  durationBars: number | null;
  gainPct: number | null;
  /** Same event under the exit-close gain variant. */
  exitCloseGainPct: number | null;
  rangeHigh: number | null;
  endKind: BreakdownKind | null;
  endTime: BarTime | null;
  rangeEndTime: BarTime | null;
}

/** One delay d of the delayed-entry (hold-confirmation) variant. */
export interface DelayedEntryDelayStats {
  /** Confirmation delay in bars: entry at signal bar + d close. */
  delayBars: number;
  retainedCount: number;
  /** Retained / original signals, 0..1 and as a percentage. */
  retainedShare: number;
  retainedSharePct: number;
  /** Retained entries on the session's last bar (exit gain exactly 0). */
  entryAtSessionEndCount: number;
  trueExitCount: number;
  forcedExitCount: number;
  exitGainPct: {
    mean: number | null;
    median: number | null;
    p25: number | null;
    p75: number | null;
    min: number | null;
    max: number | null;
    /** Sum of retained exit gains, in percentage points. */
    sumPctPoints: number;
    /** Shares use retainedCount as the denominator. */
    positive: ThresholdShare;
    zero: ThresholdShare;
    atLeast0_5Pct: ThresholdShare;
    atMostMinus0_5Pct: ThresholdShare;
  };
  /**
   * Sum of retained exit gains / original signal count, in
   * percentage points. Filter trade-off yardstick only, not a
   * portfolio return (signals overlap; no costs/slippage).
   */
  contributionPerOriginalSignalPctPoints: number;
  /** Post-entry ceiling: max high after entry, before the break bar. */
  ceilingGainPct: {
    mean: number | null;
    median: number | null;
  };
}

/** Exit reason of one trailing-stop episode. */
export type TrailingExitReason = "trailingStop" | "maxmaBreak" | "sessionForced";

/** One trailing distance d of one variant (conservative caliber). */
export interface TrailingExitDistanceStats {
  /** Trailing distance in percent (0.05 means 0.05%). */
  distancePct: number;
  /** Episodes (= signals; every signal is one episode). */
  count: number;
  gainPct: {
    mean: number | null;
    median: number | null;
    p10: number | null;
    p90: number | null;
    min: number | null;
    max: number | null;
    /** Shares use count as the denominator. */
    positive: ThresholdShare;
    atLeast0_5Pct: ThresholdShare;
    /** Mean minus the flat 0.03% round-trip cost. */
    netMeanAfterCostPct: number | null;
  };
  /** Mean of (exit bar index - signal bar index). */
  meanHoldingBars: number | null;
  exitReasons: {
    trailingStop: ThresholdShare;
    /** Variant A has no MAXMA exit: null there. */
    maxmaBreak: ThresholdShare | null;
    sessionForced: ThresholdShare;
  };
  /** Same bins as exitCloseGainPct (left-inclusive). */
  bins: BinShare[];
}

export interface TrailingExitVariantStats {
  /** A = pure trailing stop; B = trailing stop + MAXMA break. */
  variant: "A" | "B";
  label: string;
  distances: TrailingExitDistanceStats[];
}

/** One distance of the optimistic-caliber sensitivity. */
export interface TrailingOptimisticDistanceStats {
  distancePct: number;
  count: number;
  gainPct: {
    mean: number | null;
    median: number | null;
    positive: ThresholdShare;
  };
  meanHoldingBars: number | null;
  exitReasons: {
    trailingStop: ThresholdShare;
    maxmaBreak: ThresholdShare | null;
    sessionForced: ThresholdShare;
  };
}

/** One row of the exact per-bar duration distribution. */
export interface DurationExactRow {
  durationBars: number;
  count: number;
  share: number;
  sharePct: number;
  cumulativeCount: number;
  cumulativeShare: number;
  cumulativeSharePct: number;
}

/**
 * 60-minute counterpart of the duration distribution: same signal /
 * session-forced breakdown caliber as the 5m statistics, computed
 * over the full continuous bars_60m sequence.
 */
export interface Duration60mStats {
  coverage: {
    barCount: number;
    firstBar: BarTime | null;
    lastBar: BarTime | null;
  };
  sessionValidation: SessionValidation;
  signals: number;
  completedCount: number;
  trueBreakdowns: number;
  /** Share of signals (count repeats trueBreakdowns). */
  trueBreakdownShare: ThresholdShare;
  forcedBreakdowns: number;
  /** Share of signals (count repeats forcedBreakdowns). */
  forcedBreakdownShare: ThresholdShare;
  excludedCrossSessionSignals: number;
  /** Unfinished signals; always 0 (session end forces a break). */
  censored: number;
  durationBars: {
    mean: number | null;
    median: number | null;
    p25: number | null;
    p75: number | null;
    p90: number | null;
    max: number | null;
    bins: BinShare[];
  };
  /** Exact per-bar distribution, durationBars = 1..max. */
  durationExact: {
    total: number;
    maxDurationBars: number | null;
    rows: DurationExactRow[];
  };
}

/**
 * One nextBarBreak60m caliber: candidates whose next bar is in
 * the same session form the denominator; candidates on a
 * session's last bar are excluded and counted separately, so
 * denominator + excludedSessionEndCount = totalCandidates.
 * nextBarBreak / nextBarNoBreak shares use denominator (0 when
 * the denominator is 0).
 */
export interface NextBarBreak60mGroupStats {
  totalCandidates: number;
  denominator: number;
  /** Next bar close < its MAXMA (strict). */
  nextBarBreak: ThresholdShare;
  /** Next bar close >= its MAXMA (equality is not a break). */
  nextBarNoBreak: ThresholdShare;
  /** Candidates on a session's last bar, excluded above. */
  excludedSessionEndCount: number;
}

/**
 * Next-bar break probability on the full continuous 60m
 * sequence under three candidate calibers (see the module
 * header). crossUpSignal additionally splits the duration60m
 * durationBars = 1 events into true next-bar breaks and
 * session-end forced breaks.
 */
export interface NextBarBreak60mStats {
  /**
   * A: close_i > MAXMA_i and close_{i-1} < MAXMA_{i-1}, same
   * session (the duration60m signal).
   */
  crossUpSignal: NextBarBreak60mGroupStats & {
    durationOne: {
      /** duration60m events with durationBars = 1. */
      total: number;
      /** Of those, the next bar truly broke below MAXMA. */
      trueBreakdownCount: number;
      /** Of those, the signal sat on the session's last bar. */
      forcedSessionEndCount: number;
    };
  };
  /** B: every bar with close_i > MAXMA_i, any previous state. */
  allAboveMaxma: NextBarBreak60mGroupStats;
  /**
   * C: close_i > MAXMA_i and close_{i-1} > MAXMA_{i-1}; the
   * previous bar may be in the previous session, only the next
   * bar must be in the same session.
   */
  consecutiveAboveMaxma: NextBarBreak60mGroupStats;
  notes: string;
}

/** Exit reason of one strategy60mMa10Exit trade. */
export type Strategy60mExitReason = "stopLoss" | "ma10Exit" | "endOfData";

/**
 * One strategy60mMa10Exit variant (A/B/C), simulated independently
 * over the full 60m sequence with one position at a time. All
 * shares use trades as the denominator (0 when there are no
 * trades); gain% statistics are null when there are no trades.
 */
export interface Strategy60mMa10ExitVariantStats {
  variant: "A" | "B" | "C";
  label: string;
  /** Fixed stop basis: entry bar MINMA / MAXMA / no stop. */
  stopBasis: "entryMinMa" | "entryMaxMa" | "none";
  trades: number;
  /** Win rate: share of trades with gainPct > 0. */
  winRate: ThresholdShare;
  /** Trades with gainPct < 0 / gainPct === 0. */
  lossCount: number;
  zeroCount: number;
  gainPct: {
    mean: number | null;
    median: number | null;
    p10: number | null;
    p90: number | null;
    /** Sum of per-trade gain%, in percentage points. */
    sumPctPoints: number;
    /** Mean minus the flat 0.03% round-trip cost. */
    netMeanAfterCostPct: number | null;
    /** Sum minus 0.03% per trade, in percentage points. */
    netSumAfterCostPctPoints: number;
    /** Largest single-trade loss (minimum gainPct). */
    min: number | null;
    /** Largest single-trade profit (maximum gainPct). */
    max: number | null;
    /** Mean gainPct of winning trades (gainPct > 0). */
    meanWinPct: number | null;
    /** Mean gainPct of losing trades (gainPct < 0). */
    meanLossPct: number | null;
    /**
     * Largest peak-to-trough decline of the cumulative sum of
     * per-trade gain% in trade order, percentage points >= 0
     * (the cumulative curve starts at 0).
     */
    maxDrawdownPctPoints: number | null;
  };
  /** Holding bars = exit bar index - entry bar index. */
  holdingBars: {
    mean: number | null;
    median: number | null;
  };
  exitReasons: {
    /** Variant C has no stop: null there. */
    stopLoss: ThresholdShare | null;
    ma10Exit: ThresholdShare;
    /** Settled at the last bar's close, still open at data end. */
    endOfData: ThresholdShare;
  };
  /** Trades still open at the data end (= endOfData count). */
  openAtEndCount: number;
  /**
   * Stop distance (entry - stop) / entry * 100 in percent;
   * null for variant C (no stop).
   */
  stopDistancePct: {
    mean: number | null;
    median: number | null;
  } | null;
}

/**
 * 60m cross-up strategy backtest with MA10 take-profit exit and
 * three fixed-stop variants (see the module header). Coverage is
 * the full bars_60m sequence the simulation ran over.
 */
export interface Strategy60mMa10ExitStats {
  coverage: {
    barCount: number;
    firstBar: BarTime | null;
    lastBar: BarTime | null;
  };
  /** Flat round-trip cost subtracted for the net figures. */
  costPct: number;
  variants: Strategy60mMa10ExitVariantStats[];
  notes: string;
}

/**
 * Aggregate statistics for one strategy60mMa10ExitRobustness
 * group (era / year / entry session / remainder). Drawdown is
 * within the group only: cumulative gain% in trade order from a
 * starting peak of 0. Means are null for an empty group.
 */
export interface Strategy60mRobustnessGroupStats {
  trades: number;
  /** Win rate: share of trades with gainPct > 0. */
  winRate: ThresholdShare;
  grossMeanPct: number | null;
  /** Gross mean minus the flat 0.03% round-trip cost. */
  netMeanAfterCostPct: number | null;
  /** Sum of per-trade gain%, in percentage points. */
  grossSumPctPoints: number;
  maxDrawdownPctPoints: number | null;
}

export interface Strategy60mRobustnessEraStats
  extends Strategy60mRobustnessGroupStats {
  label: string;
  startYear: number;
  endYear: number;
}

export interface Strategy60mRobustnessYearStats
  extends Strategy60mRobustnessGroupStats {
  year: number;
  /** True when the net (after 0.03% cost) mean is below zero. */
  netMeanNegative: boolean;
}

/** One variant A trade, for concentration / worst-gap listings. */
export interface Strategy60mRobustnessTradeDetail {
  entryTime: BarTime;
  exitTime: BarTime;
  entryPrice: number;
  exitPrice: number;
  gainPct: number;
  exitReason: Strategy60mExitReason;
}

/** One gap-through-stop exit (exit price below the stop price). */
export interface Strategy60mRobustnessGapTradeDetail
  extends Strategy60mRobustnessTradeDetail {
  stopPrice: number;
  /** Exit bar open, which is also the exit price for gap exits. */
  exitOpen: number;
  /** (exitPrice / stopPrice - 1) * 100, always negative here. */
  gapBelowStopPct: number;
}

/**
 * Robustness breakdown of strategy60mMa10Exit variant A (entry
 * MINMA stop) over the identical simulated trades: era / year /
 * entry-session groups, profit concentration, gap-through-stop
 * exits, cost sensitivity, and reconciliation back to the
 * variant A totals. See the module header.
 */
export interface Strategy60mMa10ExitRobustnessStats {
  variant: "A";
  label: string;
  /** Flat round-trip cost subtracted for the net figures. */
  costPct: number;
  overall: Strategy60mRobustnessGroupStats;
  eras: Strategy60mRobustnessEraStats[];
  years: Strategy60mRobustnessYearStats[];
  /** Years in 2011..2026 whose net mean is below zero. */
  negativeNetYears: number[];
  concentration: {
    grossSumPctPoints: number;
    top10: {
      count: number;
      sumPctPoints: number;
      /** Top-10 sum as a percentage of the gross sum (null if 0). */
      shareOfGrossSumPct: number | null;
      trades: Strategy60mRobustnessTradeDetail[];
    };
    top20: {
      count: number;
      sumPctPoints: number;
      shareOfGrossSumPct: number | null;
      trades: Strategy60mRobustnessTradeDetail[];
    };
    /** Remaining trades after dropping the top 10 / top 20. */
    exTop10: Strategy60mRobustnessGroupStats;
    exTop20: Strategy60mRobustnessGroupStats;
  };
  gapThroughStop: {
    stopLossTrades: number;
    gap: {
      count: number;
      shareOfStopLoss: ThresholdShare;
      shareOfAllTrades: ThresholdShare;
      meanGainPct: number | null;
      sumPctPoints: number;
      /** The five worst gap exits by gainPct, worst first. */
      worstTrades: Strategy60mRobustnessGapTradeDetail[];
    };
    nonGapStop: {
      count: number;
      shareOfStopLoss: ThresholdShare;
      meanGainPct: number | null;
      sumPctPoints: number;
    };
  };
  entrySession: {
    day: Strategy60mRobustnessGroupStats;
    night: Strategy60mRobustnessGroupStats;
    anomaly: Strategy60mRobustnessGroupStats;
  };
  costSensitivity: {
    /** Gross mean gain%: the per-trade cost that zeroes the net. */
    breakEvenCostPct: number | null;
    rows: {
      costPct: number;
      netMeanPct: number | null;
      netSumPctPoints: number;
    }[];
  };
  reconciliation: {
    totalTrades: number;
    grossSumPctPoints: number;
    eraTrades: number;
    eraGrossSumPctPoints: number;
    /** Trades whose entry year falls outside every fixed era. */
    outsideEraTrades: number;
    erasMatchTotal: boolean;
    yearTrades: number;
    yearGrossSumPctPoints: number;
    /** Trades whose entry year falls outside 2011..2026. */
    outsideYearRangeTrades: number;
    yearsMatchTotal: boolean;
    entrySessionTrades: number;
    entrySessionGrossSumPctPoints: number;
    entrySessionMatchesTotal: boolean;
  };
  notes: string;
}

/**
 * One close-confirmed-stop variant (B2 = entry MAXMA stop,
 * A2 = entry MINMA stop); same statistics shape as a
 * strategy60mMa10Exit variant.
 */
export interface Strategy60mCloseStopVariantStats
  extends Omit<Strategy60mMa10ExitVariantStats, "variant"> {
  variant: "B2" | "A2";
}

/**
 * 60m cross-up strategy with close-confirmed fixed stops
 * (B2/A2) and the shared MA10 close take-profit exit.
 */
export interface Strategy60mMa10ExitCloseStopStats {
  coverage: {
    barCount: number;
    firstBar: BarTime | null;
    lastBar: BarTime | null;
  };
  /** Flat round-trip cost subtracted for the net figures. */
  costPct: number;
  variants: Strategy60mCloseStopVariantStats[];
  notes: string;
}

/** Exit reason of one strategy60mMa10ExitVariants trade. */
export type Strategy60mVariantExitReason =
  | "stopLoss"
  | "ma10Exit"
  | "sessionEnd"
  | "endOfData";

/**
 * One true re-run of variant A (entry MINMA intraday stop, MA10
 * close exit) under a night-only and/or session-end-exit rule
 * change; baselineA has neither change and reconciles with
 * strategy60mMa10Exit variant A. All shares use trades as the
 * denominator (0 when there are no trades), except
 * gapThroughStop.shareOfStopLoss, whose denominator is the
 * stop-exit count. Gain% statistics are null with no trades.
 */
export interface Strategy60mMa10ExitVariantRunStats {
  variant: "baselineA" | "nightOnly" | "sessionEndExit" | "nightOnlySessionEnd";
  label: string;
  /** Only night-session signals are accepted. */
  nightOnly: boolean;
  /** Still holding at the entry session's last bar: forced exit. */
  sessionEndExit: boolean;
  trades: number;
  /** Win rate: share of trades with gainPct > 0 (= winCount). */
  winRate: ThresholdShare;
  winCount: number;
  /** Trades with gainPct < 0 / gainPct === 0. */
  lossCount: number;
  zeroCount: number;
  gainPct: {
    mean: number | null;
    median: number | null;
    p10: number | null;
    p90: number | null;
    /** Sum of per-trade gain%, in percentage points. */
    sumPctPoints: number;
    /** Mean minus the flat 0.03% round-trip cost. */
    netMeanAfterCostPct: number | null;
    /** Sum minus 0.03% per trade, in percentage points. */
    netSumAfterCostPctPoints: number;
    /** Largest single-trade loss (minimum gainPct). */
    min: number | null;
    /** Largest single-trade profit (maximum gainPct). */
    max: number | null;
    /** Mean gainPct of winning trades (gainPct > 0). */
    meanWinPct: number | null;
    /** Mean gainPct of losing trades (gainPct < 0). */
    meanLossPct: number | null;
    /**
     * Largest peak-to-trough decline of the cumulative sum of
     * per-trade gain% in trade order, percentage points >= 0
     * (the cumulative curve starts at 0).
     */
    maxDrawdownPctPoints: number | null;
  };
  /** Holding bars = exit bar index - entry bar index. */
  holdingBars: {
    mean: number | null;
    median: number | null;
  };
  exitReasons: {
    stopLoss: ThresholdShare;
    ma10Exit: ThresholdShare;
    /** Forced exit at the entry session's last bar close. */
    sessionEnd: ThresholdShare;
    /** Settled at the last bar's close, still open at data end. */
    endOfData: ThresholdShare;
  };
  /** Trades still open at the data end (= endOfData count). */
  openAtEndCount: number;
  /** Entry signal bar's session kind (anomaly cannot signal). */
  entrySession: {
    day: ThresholdShare;
    night: ThresholdShare;
    anomaly: ThresholdShare;
  };
  /**
   * Gap-through-stop exits: stop exits filled strictly below
   * the stop price (exit bar open < stop, exit price = open).
   */
  gapThroughStop: {
    count: number;
    shareOfStopLoss: ThresholdShare;
    shareOfAllTrades: ThresholdShare;
    meanGainPct: number | null;
    sumPctPoints: number;
  };
  /**
   * Flat-state signals on a session's last bar skipped by the
   * session-end rule (sessionEndExit / nightOnlySessionEnd;
   * 0 for baselineA / nightOnly, which accept them).
   */
  skippedLastBarSignals: number;
  /**
   * Flat-state day-session signals ignored by the night-only
   * rule (nightOnly / nightOnlySessionEnd; 0 otherwise). In
   * nightOnlySessionEnd a day signal on a session's last bar
   * counts here, not in skippedLastBarSignals.
   */
  ignoredDaySignals: number;
  /**
   * Signals seen while holding (never entered, never counted
   * in skippedLastBarSignals / ignoredDaySignals): day-session
   * signals and session-last-bar signals, for transparency.
   */
  daySignalsWhileHolding: number;
  lastBarSignalsWhileHolding: number;
  /** Stop distance (entry - stop) / entry * 100 in percent. */
  stopDistancePct: {
    mean: number | null;
    median: number | null;
  };
  reconciliation: {
    exitReasonsTotal: number;
    exitReasonsMatchTrades: boolean;
    winLossZeroTotal: number;
    winLossZeroMatchTrades: boolean;
    grossSumPctPoints: number;
    /** gainPct.mean * trades (0 when there are no trades). */
    grossMeanTimesTrades: number;
    grossSumMatchesMeanTimesTrades: boolean;
    netSumPctPoints: number;
    /** grossSumPctPoints - 0.03 * trades. */
    grossSumMinusCostTimesTrades: number;
    netSumMatchesGrossMinusCost: boolean;
    entrySessionTotal: number;
    entrySessionMatchesTrades: boolean;
  };
}

/**
 * Variant A true re-runs: baselineA (unchanged rules, for
 * side-by-side comparison), nightOnly, sessionEndExit and
 * nightOnlySessionEnd, each re-simulated independently over
 * the full 60m sequence. See the module header.
 */
export interface Strategy60mMa10ExitVariantsStats {
  coverage: {
    barCount: number;
    firstBar: BarTime | null;
    lastBar: BarTime | null;
  };
  /** Flat round-trip cost subtracted for the net figures. */
  costPct: number;
  baselineA: Strategy60mMa10ExitVariantRunStats;
  nightOnly: Strategy60mMa10ExitVariantRunStats;
  sessionEndExit: Strategy60mMa10ExitVariantRunStats;
  nightOnlySessionEnd: Strategy60mMa10ExitVariantRunStats;
  reconciliation: {
    /** baselineA equals strategy60mMa10Exit variant A exactly. */
    baselineMatchesExistingVariantA: boolean;
    baselineTrades: number;
    existingVariantATrades: number;
    baselineGrossSumPctPoints: number;
    existingVariantAGrossSumPctPoints: number;
    baselineWinCount: number;
    existingVariantAWinCount: number;
  };
  notes: string;
}

/**
 * Points P&L for one run (variant A or the nightOnly re-run)
 * over its identical simulated trades: per-trade points are
 * exit price - entry price, kept fractional (a stop fill at the
 * entry bar's MINMA need not be an integer) and never rounded.
 * Means / median / extremes / drawdowns are null with no trades;
 * sums are 0 then.
 */
export interface Strategy60mPointsRunStats {
  variant: "A" | "nightOnly";
  label: string;
  trades: number;
  /** Sum of per-trade gain%, percentage points (reconciliation). */
  grossSumPctPoints: number;
  points: {
    /** Sum of per-trade points (exit - entry), gross. */
    grossSum: number;
    grossMean: number | null;
    /** Median per-trade gross points (type7). */
    grossMedian: number | null;
    /** Gross sum minus the flat 4 points per trade. */
    netSumAfter4PointsCost: number;
    netMeanAfter4PointsCost: number | null;
    /**
     * The flat 0.03% round-trip cost converted to points:
     * sum over trades of entry price * 0.03%.
     */
    costPctPointsSum: number;
    /** Gross sum minus costPctPointsSum. */
    netSumAfterCostPctPoints: number;
    netMeanAfterCostPctPoints: number | null;
    /**
     * Largest peak-to-trough decline of the cumulative gross
     * points curve in trade (exit) order, starting peak 0.
     */
    maxDrawdownGross: number | null;
    /** Same, on the net-of-4-points-per-trade curve. */
    maxDrawdownNetAfter4PointsCost: number | null;
    /** Largest single-trade gross profit / loss, in points. */
    maxWin: number | null;
    maxLoss: number | null;
    /** Trades with gross points > 0 / < 0 / === 0. */
    winCount: number;
    lossCount: number;
    zeroCount: number;
    /** Mean gross points of winning / losing trades. */
    meanWin: number | null;
    meanLoss: number | null;
  };
}

/**
 * Variant A and night-only-entry points P&L over the identical
 * trades behind strategy60mMa10Exit variant A and
 * strategy60mMa10ExitVariants.nightOnly. See the module header.
 */
export interface Strategy60mMa10ExitPointsStats {
  coverage: {
    barCount: number;
    firstBar: BarTime | null;
    lastBar: BarTime | null;
  };
  /** Flat cost per side, in points. */
  costPointsPerSide: number;
  /** Flat round-trip cost per trade, in points (= 2 per side). */
  costPointsPerTrade: number;
  /** Flat round-trip cost converted to points for comparison. */
  costPct: number;
  variantA: Strategy60mPointsRunStats;
  nightOnly: Strategy60mPointsRunStats;
  reconciliation: {
    variantATrades: number;
    existingVariantATrades: number;
    variantATradesMatch: boolean;
    variantAGrossSumPctPoints: number;
    existingVariantAGrossSumPctPoints: number;
    variantAGrossSumPctMatches: boolean;
    nightOnlyTrades: number;
    existingNightOnlyTrades: number;
    nightOnlyTradesMatch: boolean;
    nightOnlyGrossSumPctPoints: number;
    existingNightOnlyGrossSumPctPoints: number;
    nightOnlyGrossSumPctMatches: boolean;
  };
  notes: string;
}

/**
 * Aggregate statistics for one
 * strategy60mMa10ExitNightOnlyRobustness group (overall / era /
 * year), points-first: net points subtract the flat 4 points per
 * trade; the gain% sums are the secondary check (net % subtracts
 * the flat 0.03% per trade). Win = gross points > 0. Means are
 * null for an empty group; sums are 0 then.
 */
export interface Strategy60mNightOnlyRobustnessGroupStats {
  trades: number;
  /** Trades with gross points > 0 / < 0 / === 0. */
  winCount: number;
  lossCount: number;
  zeroCount: number;
  /** Win rate: share of trades with gross points > 0. */
  winRate: ThresholdShare;
  /** Sum of per-trade gross points (exit - entry). */
  grossSumPoints: number;
  grossMeanPoints: number | null;
  /** Gross sum minus the flat 4 points per trade. */
  netSumPoints: number;
  netMeanPoints: number | null;
  /** Sum of per-trade gain%, in percentage points. */
  grossSumPctPoints: number;
  /** Gross % sum minus 0.03% per trade, in percentage points. */
  netSumPctPoints: number;
}

export interface Strategy60mNightOnlyRobustnessEraStats
  extends Strategy60mNightOnlyRobustnessGroupStats {
  label: string;
  startYear: number;
  endYear: number;
}

export interface Strategy60mNightOnlyRobustnessYearStats
  extends Strategy60mNightOnlyRobustnessGroupStats {
  year: number;
  /** True when the year's net points sum is below zero. */
  netNegative: boolean;
}

/** One nightOnly trade, for the concentration listing. */
export interface Strategy60mNightOnlyRobustnessTradeDetail {
  entryTime: BarTime;
  exitTime: BarTime;
  entryPrice: number;
  exitPrice: number;
  /** Gross points (exit - entry), kept fractional. */
  grossPoints: number;
  /** Gross points minus the flat 4-point cost. */
  netPoints: number;
  gainPct: number;
  exitReason: Strategy60mVariantExitReason;
}

/** Top-N slice of the gross-points ranking. */
export interface Strategy60mNightOnlyRobustnessTopSlice {
  count: number;
  /** Sum of the slice's gross points. */
  sumPoints: number;
  /**
   * Slice sum as a percentage of the gross points total
   * (null when the gross total is 0).
   */
  shareOfGrossSumPct: number | null;
  trades: Strategy60mNightOnlyRobustnessTradeDetail[];
}

/** Top-N slice of the gross gain% ranking. */
export interface Strategy60mNightOnlyRobustnessTopSlicePct {
  count: number;
  /** Sum of the slice's gain%, in percentage points. */
  sumPctPoints: number;
  /**
   * Slice sum as a percentage of the gross gain% total
   * (null when the gross total is 0).
   */
  shareOfGrossSumPct: number | null;
  trades: Strategy60mNightOnlyRobustnessTradeDetail[];
}

/**
 * Longest run of consecutive losing trades on one basis
 * (net points < 0 or gross points < 0), first occurrence on
 * ties. Trade numbers are 1-based in trade (exit) order;
 * times are null and sums 0 when there is no losing trade.
 */
export interface Strategy60mNightOnlyRobustnessLosingStreak {
  count: number;
  startTradeNo: number | null;
  endTradeNo: number | null;
  startEntryTime: BarTime | null;
  startExitTime: BarTime | null;
  endEntryTime: BarTime | null;
  endExitTime: BarTime | null;
  /** Sum of gross / net points over the streak. */
  grossSumPoints: number;
  netSumPoints: number;
}

/**
 * Robustness breakdown of the night-only-entry re-run
 * (strategy60mMa10ExitVariants.nightOnly) over its identical
 * simulated trades, points-first: eras / years, profit
 * concentration, gap-through-stop exits, maximum-drawdown pain
 * on the cumulative net-points curve, longest losing streaks,
 * and reconciliation back to the existing nightOnly gain% and
 * points statistics. See the module header.
 */
export interface Strategy60mMa10ExitNightOnlyRobustnessStats {
  variant: "nightOnly";
  label: string;
  coverage: {
    barCount: number;
    firstBar: BarTime | null;
    lastBar: BarTime | null;
  };
  /** Flat round-trip cost, in points per trade. */
  costPointsPerTrade: number;
  /** Flat round-trip cost subtracted for the net % figures. */
  costPct: number;
  overall: Strategy60mNightOnlyRobustnessGroupStats & {
    /** Max drawdown of the cumulative gross-points curve. */
    maxDrawdownGrossPoints: number | null;
    /** Max drawdown of the cumulative net-points curve. */
    maxDrawdownNetPoints: number | null;
    /** Max drawdown of the cumulative gain% curve, pct points. */
    maxDrawdownPctPoints: number | null;
  };
  eras: Strategy60mNightOnlyRobustnessEraStats[];
  /** Every year 2011..2026, empty years included. */
  years: Strategy60mNightOnlyRobustnessYearStats[];
  /** Years whose net points sum is below zero. */
  negativeNetYears: number[];
  /** Worst / best year by net points (first on ties). */
  worstYear: { year: number; trades: number; netSumPoints: number } | null;
  bestYear: { year: number; trades: number; netSumPoints: number } | null;
  concentration: {
    grossSumPoints: number;
    top5: Strategy60mNightOnlyRobustnessTopSlice;
    top10: Strategy60mNightOnlyRobustnessTopSlice;
    top20: Strategy60mNightOnlyRobustnessTopSlice;
    /** Remaining trades after dropping the top 10 by gross points. */
    exTop10: {
      trades: number;
      grossSumPoints: number;
      netSumPoints: number;
      netMeanPoints: number | null;
      /** True when the ex-top-10 net sum is below zero. */
      netTurnsNegative: boolean;
    };
  };
  /**
   * Profit concentration on the gain% basis: trades ranked by
   * gainPct descending (ties by entry order), top 5 / 10 / 20
   * sums in percentage points and shares of the gross gain%
   * total, the points-ranked top 10 re-expressed in gain%, and
   * the remainder after dropping the gain%-ranked top 10.
   */
  concentrationPct: {
    grossSumPctPoints: number;
    top5: Strategy60mNightOnlyRobustnessTopSlicePct;
    top10: Strategy60mNightOnlyRobustnessTopSlicePct;
    top20: Strategy60mNightOnlyRobustnessTopSlicePct;
    /**
     * The same trades as concentration.top10 (gross-points
     * ranking), summed on the gain% basis.
     */
    pointsRankedTop10: Strategy60mNightOnlyRobustnessTopSlicePct;
    /** Remaining trades after dropping the top 10 by gainPct. */
    exTop10Pct: {
      trades: number;
      grossSumPctPoints: number;
      /** Gross % sum minus 0.03% per remaining trade. */
      netSumPctPoints: number;
      /** Net % sum per remaining trade (null when none remain). */
      netMeanPct: number | null;
      /** True when the ex-top-10 net % sum is below zero. */
      netTurnsNegative: boolean;
    };
  };
  /**
   * Mean entry price (entryPrice) overall, for 2017-2019
   * entries pooled, and for 2026 entries; entry years are the
   * entry bar's Asia/Taipei calendar year, as in years. Means
   * and ratios are null when their group / denominator is
   * empty (or the denominator mean is 0).
   */
  entryPriceLevel: {
    overall: { trades: number; meanEntryPrice: number | null };
    pooled2017_2019: { trades: number; meanEntryPrice: number | null };
    year2026: { trades: number; meanEntryPrice: number | null };
    /** 2026 mean entry price as a multiple of the overall mean. */
    ratio2026ToOverall: number | null;
    /** 2026 mean entry price as a multiple of the 2017-2019 mean. */
    ratio2026To2017_2019: number | null;
  };
  /**
   * 2026-entry trades on both bases, with the price-level
   * effect quantified: the effective entry level implied by
   * gross points / (gross gain% / 100), and the counterfactual
   * 2026 gross / net points had the same gain% sum been earned
   * at the 2017-2019 mean entry price (net subtracts the flat
   * 4 points per 2026 trade). Effective levels are null when
   * the gross gain% sum is 0; counterfactuals are null when
   * there is no 2017-2019 mean entry price.
   */
  year2026Divergence: {
    trades: number;
    grossSumPctPoints: number;
    /** Gross % sum minus 0.03% per 2026 trade. */
    netSumPctPoints: number;
    grossSumPoints: number;
    /** Gross points minus the flat 4 points per 2026 trade. */
    netSumPoints: number;
    meanEntryPrice: number | null;
    effectiveEntryLevel2026: number | null;
    counterfactualGrossPointsAt2017_2019Level: number | null;
    counterfactualNetPointsAt2017_2019Level: number | null;
    /** Same effective-level formula over all trades. */
    effectiveEntryLevelOverall: number | null;
  };
  gapThroughStop: {
    stopLossTrades: number;
    count: number;
    shareOfStopLoss: ThresholdShare;
    shareOfAllTrades: ThresholdShare;
    /** Sum / mean of the gap trades' gross points. */
    sumPoints: number;
    meanPoints: number | null;
    /** Sum / mean of the gap trades' gain%. */
    sumPctPoints: number;
    meanGainPct: number | null;
  };
  /**
   * Maximum drawdown of the cumulative net-points curve in
   * trade (exit) order, starting at 0. The peak is the last
   * attainment of the peak value before the trough; a peak at
   * the starting 0 has isStart true and no time (elapsed-day
   * fields are null then). Times are the exit bar's start
   * (Asia/Taipei), the same convention as the trade details.
   * All fields are null / 0-shaped with no trades.
   */
  drawdown: {
    maxDrawdownNetPoints: number | null;
    peak: {
      value: number;
      isStart: boolean;
      /** 1-based trade number that reached the peak; 0 = start. */
      tradeNo: number;
      time: BarTime | null;
    } | null;
    trough: {
      value: number;
      tradeNo: number;
      time: BarTime;
    } | null;
    /** Peak-to-trough elapsed calendar days (fractional). */
    peakToTroughDays: number | null;
    /** Trades after the peak up to and including the trough. */
    tradesPeakToTrough: number | null;
    recovery: {
      recovered: boolean;
      /** First exit at which cumulative net >= peak value. */
      time: BarTime | null;
      tradeNo: number | null;
      /** Peak-to-recovery elapsed calendar days (fractional). */
      underwaterDays: number | null;
      /** Cumulative net points after the last trade. */
      finalCumulativeNetPoints: number;
      /** Peak value minus the final cumulative value. */
      shortfallFromPeakPoints: number | null;
    };
  };
  longestLosingStreak: {
    /** Basis: net points (gross - 4) < 0. */
    net: Strategy60mNightOnlyRobustnessLosingStreak;
    /** Basis: gross points < 0. */
    gross: Strategy60mNightOnlyRobustnessLosingStreak;
  };
  reconciliation: {
    totalTrades: number;
    grossSumPoints: number;
    netSumPoints: number;
    eraTrades: number;
    eraGrossSumPoints: number;
    eraNetSumPoints: number;
    outsideEraTrades: number;
    erasMatchTotal: boolean;
    yearTrades: number;
    yearGrossSumPoints: number;
    yearNetSumPoints: number;
    outsideYearRangeTrades: number;
    yearsMatchTotal: boolean;
    /** Existing strategy60mMa10ExitVariants.nightOnly figures. */
    existingNightOnlyTrades: number;
    tradesMatchExistingNightOnly: boolean;
    existingNightOnlyWinCount: number;
    winCountMatchesExistingNightOnly: boolean;
    existingNightOnlyGrossSumPctPoints: number;
    grossSumPctMatchesExistingNightOnly: boolean;
    existingNightOnlyGapCount: number;
    gapCountMatchesExistingNightOnly: boolean;
    existingNightOnlyGapSumPctPoints: number;
    gapSumPctMatchesExistingNightOnly: boolean;
    /** Existing strategy60mMa10ExitPoints.nightOnly figures. */
    existingPointsGrossSumPoints: number;
    grossSumPointsMatchesExistingPoints: boolean;
    existingPointsNetSumPoints: number;
    netSumPointsMatchesExistingPoints: boolean;
    existingPointsMaxDrawdownNetPoints: number | null;
    maxDrawdownNetMatchesExistingPoints: boolean;
  };
  notes: string;
}

/**
 * Daily-bar variant A (strategy1dMa10Exit): the 60m variant A
 * rules on the daily sequence (entry-bar MINMA intraday stop,
 * MA10 close exit, one position at a time, end-of-data
 * settlement), with gain% and points statistics. All shares use
 * trades as the denominator; means / extremes / drawdowns are
 * null with no trades. See the module header.
 */
export interface Strategy1dMa10ExitStats {
  coverage: {
    barCount: number;
    firstBar: BarTime | null;
    lastBar: BarTime | null;
  };
  /** Flat round-trip cost subtracted for the net % figures. */
  costPct: number;
  /** Flat round-trip cost, in points per trade. */
  costPointsPerTrade: number;
  trades: number;
  /** Win rate: share of trades with gainPct > 0. */
  winRate: ThresholdShare;
  winCount: number;
  /** Trades with gainPct < 0 / gainPct === 0. */
  lossCount: number;
  zeroCount: number;
  gainPct: {
    mean: number | null;
    median: number | null;
    p10: number | null;
    p90: number | null;
    /** Sum of per-trade gain%, in percentage points. */
    sumPctPoints: number;
    /** Mean minus the flat 0.03% round-trip cost. */
    netMeanAfterCostPct: number | null;
    /** Sum minus 0.03% per trade, in percentage points. */
    netSumAfterCostPctPoints: number;
    /** Largest single-trade loss / profit (min / max gainPct). */
    min: number | null;
    max: number | null;
    /** Mean gainPct of winning / losing trades. */
    meanWinPct: number | null;
    meanLossPct: number | null;
    /**
     * Largest peak-to-trough decline of the cumulative gain%
     * curve in trade order from 0, percentage points; the net
     * variant subtracts 0.03% per trade first.
     */
    maxDrawdownPctPoints: number | null;
    maxDrawdownNetPctPoints: number | null;
  };
  points: {
    /** Sum of per-trade gross points (exit - entry). */
    grossSum: number;
    /** Gross sum minus the flat 4 points per trade. */
    netSumAfter4PointsCost: number;
    grossMean: number | null;
    netMeanAfter4PointsCost: number | null;
    /** Median per-trade gross points (type7). */
    grossMedian: number | null;
    /** Max drawdown of the cumulative gross / net points curve. */
    maxDrawdownGross: number | null;
    maxDrawdownNetAfter4PointsCost: number | null;
    /** Largest single-trade gross profit / loss, in points. */
    maxWin: number | null;
    maxLoss: number | null;
    /** Mean gross points of winning / losing trades. */
    meanWin: number | null;
    meanLoss: number | null;
  };
  /** Holding bars = exit bar index - entry bar index (days). */
  holdingBars: {
    mean: number | null;
    median: number | null;
  };
  exitReasons: {
    stopLoss: ThresholdShare;
    ma10Exit: ThresholdShare;
    /** Settled at the last bar's close, still open at data end. */
    endOfData: ThresholdShare;
  };
  /** Trades still open at the data end (= endOfData count). */
  openAtEndCount: number;
  /** Stop distance (entry - entry MINMA) / entry * 100, percent. */
  stopDistancePct: {
    mean: number | null;
    median: number | null;
  };
  notes: string;
}

/**
 * One same-capital (1x notional exposure) equity curve starting at
 * 100 on the first daily bar's close. Daily returns are the
 * barCount - 1 close-to-close returns (strategy flat days are 0 and
 * are included). Percent fields are in percent units; the maximum
 * drawdown is a positive magnitude. Nulls mark undefined values
 * (too few returns, zero variance / drawdown, non-positive final
 * capital, or a zero-length calendar span).
 */
export interface CapitalCurveMetrics {
  label: string;
  /** Cost basis wording for this curve (buy & hold: no cost). */
  costBasis: string;
  startingCapital: number;
  /** Number of daily returns (= daily bars - 1 when bars exist). */
  returnCount: number;
  finalCapital: number | null;
  finalMultiple: number | null;
  totalReturnPct: number | null;
  /** (finalMultiple ^ (1 / years) - 1) * 100. */
  cagrPct: number | null;
  /** Largest peak-to-trough decline, percent, positive magnitude. */
  maxDrawdownPct: number | null;
  maxDrawdownPeakDate: string | null;
  maxDrawdownTroughDate: string | null;
  maxDrawdownPeakCapital: number | null;
  maxDrawdownTroughCapital: number | null;
  /** Mean / sample (ddof=1) standard deviation of daily returns, %. */
  dailyReturnMeanPct: number | null;
  dailyReturnStdDevPct: number | null;
  /** Sample daily-return sd * sqrt(252), percent. */
  annualizedVolatilityPct: number | null;
  /** Risk-free rate 0: mean / sample sd * sqrt(252). */
  sharpe: number | null;
  /** CAGR% / maxDrawdownPct. */
  calmar: number | null;
  worstDailyReturnPct: number | null;
  worstDailyReturnDate: string | null;
  bestDailyReturnPct: number | null;
  bestDailyReturnDate: string | null;
  /** Return days with market exposure (buy & hold: all of them). */
  exposedReturnDays: number;
  exposureSharePct: number | null;
}

/** Worst single trade of the daily strategy, before/after leverage. */
export interface CapitalWorstTrade {
  entryDate: string;
  exitDate: string;
  entryPrice: number;
  exitPrice: number;
  stopPrice: number | null;
  exitReason: Strategy60mExitReason;
  /** Exit index - entry index, in daily bars. */
  holdingBars: number;
  /**
   * Compounded return over the trade's return slots (entry-day
   * cost slot plus exposure days), cost basis A, percent. Equals
   * ((1 - 4 / entryPrice) * exitPrice / entryPrice - 1) * 100.
   */
  unleveragedReturnPct: number;
  /** Same slots with each daily return multiplied by leverage. */
  leveragedReturnPct: number | null;
}

/**
 * Same-capital comparison (capitalComparison) of the daily
 * variant A strategy against buy & hold on the identical
 * continuous-contract daily sequence, plus a leveraged re-run of
 * the strategy (daily returns scaled by a constant leverage,
 * rebalanced daily) whose maximum drawdown matches buy & hold.
 * Read-only re-aggregation of the identical strategy1dMa10Exit
 * trades; see the module header for the exact caliber.
 */
export interface CapitalComparisonStats {
  coverage: {
    barCount: number;
    /** Trading days (from bucket key s when present), YYYY-MM-DD. */
    firstDate: string | null;
    lastDate: string | null;
    firstClose: number | null;
    lastClose: number | null;
    /** lastDate - firstDate in calendar days. */
    calendarDays: number | null;
    /** calendarDays / 365.25, the CAGR year count. */
    years: number | null;
    returnCount: number;
  };
  reconciliation: {
    trades: number;
    grossPoints: number;
    costPointsPerTrade: number;
    totalCostPoints: number;
    netPoints: number;
    exitReasons: {
      stopLoss: number;
      ma10Exit: number;
      /** Still open at the data end, marked to the last close. */
      endOfData: number;
    };
    openAtEndCount: number;
    /** The trade count includes any end-of-data open trade. */
    includesOpenAtEndInTrades: boolean;
    /** Mean of (exit index - entry index), daily bars. */
    meanHoldingBars: number | null;
    /** Mean of (exit index - entry index + 1), daily bars. */
    meanHoldingBarsInclusive: number | null;
    /** Sum of (exit - entry) over trades: exposed return days. */
    exposedReturnDays: number;
    exposureSharePct: number | null;
    /** Sum of (exit - entry + 1) over trades. */
    holdingBarsInclusive: number;
    holdingBarsInclusiveSharePct: number | null;
    /** lastClose / firstClose, the buy & hold multiple check. */
    buyHoldMultipleCheck: number | null;
    buyHoldMultipleMatchesFinalMultiple: boolean;
  };
  /** Strategy, cost A: 4 points / entry price per trade (main). */
  strategyCostA: CapitalCurveMetrics;
  /** Strategy, cost B: flat 0.03% per trade. */
  strategyCostB: CapitalCurveMetrics;
  /** Same daily sequence held throughout, no cost deducted. */
  buyAndHold: CapitalCurveMetrics;
  comparison: {
    sharpeStrategyCostA: number | null;
    sharpeStrategyCostB: number | null;
    sharpeBuyAndHold: number | null;
    sharpeCostARatioToBuyAndHold: number | null;
    sharpeCostADifferenceToBuyAndHold: number | null;
    calmarStrategyCostA: number | null;
    calmarStrategyCostB: number | null;
    calmarBuyAndHold: number | null;
    calmarCostARatioToBuyAndHold: number | null;
    calmarCostADifferenceToBuyAndHold: number | null;
    strategyCostAWinsSharpe: boolean | null;
    strategyCostAWinsCalmar: boolean | null;
  };
  leveragedStrategyCostA: {
    /** Bisection leverage matching the buy & hold max drawdown. */
    leverage: number | null;
    targetMaxDrawdownPct: number | null;
    /** |leveraged max drawdown - target|, percentage points. */
    maxDrawdownDifferencePctPoints: number | null;
    metrics: CapitalCurveMetrics | null;
    worstDailyReturnPctUnleveraged: number | null;
    worstDailyReturnDateUnleveraged: string | null;
    /** Worst trade by unleveraged return, with its leveraged one. */
    worstTrade: CapitalWorstTrade | null;
    /** Minimum leveraged per-trade compounded return, percent. */
    minLeveragedTradeReturnPct: number | null;
  };
  notes: string;
}

export type Strategy1dSide = "long" | "short";

/**
 * One simulation group of strategy1dLongShort (pure long, pure
 * short, or the combined long/short state machine). Gain% and
 * points are signed by side (short: (entry - exit) / entry and
 * entry - exit); net points subtract a flat 4 points per trade.
 * Points drawdowns are on the cumulative per-trade points curve
 * in trade (exit) order from 0. Capital is the same-capital
 * 1x-notional daily mark-to-market curve (cost 4 points / entry
 * price deducted on the entry day), identical caliber to
 * capitalComparison cost A. Blocked signals are entry signals
 * of a side this group trades that arrived while a position was
 * open (including on the exit bar, which never re-enters).
 */
export interface Strategy1dLongShortGroupStats {
  variant: "longOnly" | "shortOnly" | "combined";
  label: string;
  trades: number;
  longTrades: number;
  shortTrades: number;
  /** Win rate: share of trades with signed gainPct > 0. */
  winRate: ThresholdShare;
  winCount: number;
  lossCount: number;
  zeroCount: number;
  gainPct: {
    mean: number | null;
    median: number | null;
    sumPctPoints: number;
    min: number | null;
    max: number | null;
    meanWinPct: number | null;
    meanLossPct: number | null;
  };
  points: {
    grossSum: number;
    netSumAfter4PointsCost: number;
    grossMean: number | null;
    netMeanAfter4PointsCost: number | null;
    grossMedian: number | null;
    maxDrawdownGross: number | null;
    maxDrawdownNetAfter4PointsCost: number | null;
    maxWin: number | null;
    maxLoss: number | null;
    meanWin: number | null;
    meanLoss: number | null;
  };
  /** Holding bars = exit bar index - entry bar index (days). */
  holdingBars: {
    mean: number | null;
    median: number | null;
  };
  exitReasons: {
    stopLoss: ThresholdShare;
    ma10Exit: ThresholdShare;
    /** Settled at the last bar's close, still open at data end. */
    endOfData: ThresholdShare;
  };
  /** Trades still open at the data end (= endOfData count). */
  openAtEndCount: number;
  /** |entry - stop| / entry * 100, percent. */
  stopDistancePct: {
    mean: number | null;
    median: number | null;
  };
  blockedSignals: {
    long: number;
    short: number;
    total: number;
  };
  capital: CapitalCurveMetrics;
}

/** Pure-short era row, grouped by entry trading-day year. */
export interface Strategy1dShortEraStats {
  label: string;
  fromYear: number;
  toYear: number;
  trades: number;
  winRate: ThresholdShare;
  winCount: number;
  grossSumPoints: number;
  /** Gross points minus a flat 4 points per trade. */
  netSumPoints: number;
  netMeanPoints: number | null;
  gainPctMean: number | null;
  gainPctMedian: number | null;
}

/**
 * Daily variant A plus its symmetric short side
 * (strategy1dLongShort): pure long / pure short / combined
 * state machine over bars_1d, pure-short era split, and the
 * combined-vs-pure / combined-vs-long-only differences. The
 * pure-long group reconciles against strategy1dMa10Exit over
 * the identical bars. See the module header for the caliber.
 */
export interface Strategy1dLongShortStats {
  coverage: {
    barCount: number;
    firstDate: string | null;
    lastDate: string | null;
    firstBar: BarTime | null;
    lastBar: BarTime | null;
    calendarDays: number | null;
    years: number | null;
    returnCount: number;
  };
  /** Flat round-trip cost, in points per trade. */
  costPointsPerTrade: number;
  longOnly: Strategy1dLongShortGroupStats;
  shortOnly: Strategy1dLongShortGroupStats;
  combined: Strategy1dLongShortGroupStats;
  combinedVsPure: {
    combinedLongTrades: number;
    pureLongTrades: number;
    /** combinedLongTrades - pureLongTrades. */
    longTradeDifference: number;
    combinedShortTrades: number;
    pureShortTrades: number;
    /** combinedShortTrades - pureShortTrades. */
    shortTradeDifference: number;
    blockedLongSignals: number;
    blockedShortSignals: number;
    blockedTotalSignals: number;
  };
  shortOnlyEras: Strategy1dShortEraStats[];
  /** Pure-short entries outside 2011..2026 (not in any era). */
  outsideEraShortTrades: number;
  outsideEraShortNetPoints: number;
  combinedVsLongOnly: {
    grossPointsDifference: number;
    /** Combined net points (after 4/trade) minus pure long's. */
    netPointsDifference: number;
    sharpeCombined: number | null;
    sharpeLongOnly: number | null;
    sharpeDifference: number | null;
    capitalMaxDrawdownPctCombined: number | null;
    capitalMaxDrawdownPctLongOnly: number | null;
    /** Combined minus long-only; negative = smaller drawdown. */
    capitalMaxDrawdownPctDifference: number | null;
    pointsMaxDrawdownNetCombined: number | null;
    pointsMaxDrawdownNetLongOnly: number | null;
    pointsMaxDrawdownNetDifference: number | null;
    finalMultipleCombined: number | null;
    finalMultipleLongOnly: number | null;
    cagrPctDifference: number | null;
  };
  reconciliation: {
    longOnlyTrades: number;
    strategy1dMa10ExitTrades: number;
    tradesMatch: boolean;
    longOnlyWinCount: number;
    strategy1dMa10ExitWinCount: number;
    winCountMatch: boolean;
    longOnlyGainPctMean: number | null;
    strategy1dMa10ExitGainPctMean: number | null;
    gainPctMeanMatch: boolean;
    longOnlyGrossPoints: number;
    strategy1dMa10ExitGrossPoints: number;
    grossPointsMatch: boolean;
    longOnlyNetPoints: number;
    strategy1dMa10ExitNetPoints: number;
    netPointsMatch: boolean;
    longOnlyPointsMaxDrawdownGross: number | null;
    strategy1dMa10ExitPointsMaxDrawdownGross: number | null;
    pointsMaxDrawdownGrossMatch: boolean;
    eraShortTrades: number;
    eraNetPoints: number;
    shortOnlyNetPoints: number;
    erasMatchShortOnly: boolean;
  };
  notes: string;
}

export type DailyExitSweepKey =
  | "ma5"
  | "ma10"
  | "ma20"
  | "maxma"
  | "minma"
  | "splitMa10Ma20"
  | "splitMa10Minma";

/** Era row of one dailyExitSweep variant, grouped by exit year. */
export interface DailyExitSweepEraStats {
  label: string;
  fromYear: number;
  toYear: number;
  /** Closed trades whose (last) exit year falls in the era. */
  trades: number;
  /** Sum of gross points minus a flat 4 points per trade. */
  netPointsAfter4: number;
}

/**
 * Position still open at the data end of one dailyExitSweep
 * variant. It is excluded from every closed-trade statistic of
 * the variant and reported only here.
 */
export interface DailyExitSweepOpenPosition {
  entryDate: string;
  entryPrice: number;
  /** Fixed stop: the entry bar's MINMA. */
  stopPrice: number;
  lastDate: string;
  lastClose: number;
  /** Fraction still held: 1, or 0.5 after a split first-half exit. */
  remainingFraction: number;
  /** Split variants only: first-half exit date / price, else null. */
  partialExitDate: string | null;
  partialExitPrice: number | null;
  /** 0.5 * (partialExitPrice - entryPrice); null before any partial. */
  realizedPartialPoints: number | null;
  /** remainingFraction * (lastClose - entryPrice), points. */
  floatingPoints: number;
  /** floatingPoints / entryPrice * 100, percent. */
  floatingPct: number;
  /** (realizedPartialPoints ?? 0) + floatingPoints, before costs. */
  totalMarkToMarketPoints: number;
}

/**
 * One dailyExitSweep variant (single exit line or split exit),
 * re-simulated from scratch over bars_1d. All statistics cover
 * closed trades only; shares use closed trades as denominator.
 */
export interface DailyExitSweepVariantStats {
  key: DailyExitSweepKey;
  label: string;
  isSplit: boolean;
  /** Exit line of the (first) exit: MA5/MA10/MA20/MAXMA/MINMA. */
  firstExitLine: string;
  /** Split variants: second-half exit line (MA20/MINMA), else null. */
  secondExitLine: string | null;
  /** Closed trades (open-at-end excluded; see openAtEnd). */
  trades: number;
  /** Win rate: share of closed trades with gross points > 0. */
  winRate: ThresholdShare;
  winCount: number;
  lossCount: number;
  zeroCount: number;
  /** Gross points / entry price * 100 per closed trade, percent. */
  gainPct: {
    mean: number | null;
    median: number | null;
  };
  points: {
    grossSum: number;
    /** Gross sum minus a flat 4 points per closed trade. */
    netSumAfter4PointsCost: number;
    /** Split variants only: gross minus 6 points per trade. */
    netSumAfter6PointsCost: number | null;
    grossMean: number | null;
    netMeanAfter4PointsCost: number | null;
    netMeanAfter6PointsCost: number | null;
  };
  /**
   * Largest peak-to-trough decline of the cumulative closed-trade
   * net points curve (gross - 4 per trade, exit order, from 0).
   */
  maxDrawdownNetAfter4Points: number | null;
  /** Holding bars = (last) exit index - entry index, daily bars. */
  holdingBars: {
    mean: number | null;
    median: number | null;
  };
  exitReasons: {
    /** Single-exit variants only, else null. */
    stopLoss: ThresholdShare | null;
    exitLine: ThresholdShare | null;
    /** Split variants only, else null: stopped before any partial. */
    fullStopLoss: ThresholdShare | null;
    /** Split: first half exit-line, remaining half stopped. */
    partialThenStopLoss: ThresholdShare | null;
    /** Split: both halves exit-line (possibly on the same bar). */
    bothExitLine: ThresholdShare | null;
  };
  /** Closed trade with the largest gross points, if any. */
  largestTrade: {
    grossPoints: number;
    entryDate: string;
    /** (Last) exit date. */
    exitDate: string;
    /** Split variants: first-half exit date, else null. */
    firstExitDate: string | null;
    entryPrice: number;
    /** Exit price; split variants: mean of the two half exits. */
    weightedExitPrice: number;
  } | null;
  /**
   * Net points after 4/trade with the largest trade removed
   * entirely: (grossSum - largest gross) - 4 * (trades - 1).
   */
  netSumAfter4ExcludingLargestTrade: number;
  /** Era net points (after 4/trade) by (last) exit year. */
  eras: DailyExitSweepEraStats[];
  /** Closed trades whose exit year is outside 2011..2026. */
  outsideEraTrades: number;
  outsideEraNetPointsAfter4: number;
  /**
   * Give-back per closed trade, averaged: holding-period peak
   * minus weighted exit price, in points and as % of entry
   * price. Peak is the highest close (byHighestClose) or the
   * highest high (byHighestHigh) over entry..(last) exit bars
   * inclusive.
   */
  giveBack: {
    byHighestClose: {
      meanPoints: number | null;
      meanPct: number | null;
    };
    byHighestHigh: {
      meanPoints: number | null;
      meanPct: number | null;
    };
  };
  openAtEnd: DailyExitSweepOpenPosition | null;
}

/**
 * Daily exit-line sweep + split exits (dailyExitSweep) over
 * bars_1d: five single-exit variants and two split variants,
 * each truly re-simulated with the daily variant A entry/stop
 * caliber. See the module header.
 */
export interface DailyExitSweepStats {
  coverage: {
    barCount: number;
    firstDate: string | null;
    lastDate: string | null;
    firstBar: BarTime | null;
    lastBar: BarTime | null;
  };
  /** Flat cost subtracted per closed trade, points. */
  costPointsPerTrade: number;
  /** Alternative flat cost also reported for split variants. */
  splitAlternativeCostPointsPerTrade: number;
  /** Latest daily bar with its MA/MAXMA/MINMA values. */
  latestBar: {
    date: string;
    o: number;
    h: number;
    l: number;
    c: number;
    ma5: number | null;
    ma10: number | null;
    ma20: number | null;
    maxMa: number | null;
    minMa: number | null;
    /** c - MAXMA, points (null during the 20-bar warm-up). */
    closeMinusMaxMaPoints: number | null;
    /** (c / MAXMA - 1) * 100, percent. */
    closeMinusMaxMaPct: number | null;
  } | null;
  /** MA10 baseline position state at the data end. */
  baseline: {
    key: "ma10";
    holding: boolean;
    openAtEnd: DailyExitSweepOpenPosition | null;
  };
  variants: DailyExitSweepVariantStats[];
  reconciliation: {
    baselineTrades: number;
    baselineGrossPoints: number;
    baselineNetPointsAfter4: number;
    /** 1 when the baseline is still holding at the data end. */
    baselineOpenAtEndExcluded: number;
    strategy1dMa10ExitTrades: number;
    strategy1dMa10ExitGrossPoints: number;
    strategy1dMa10ExitNetPointsAfter4: number;
    /**
     * Baseline minus strategy1dMa10Exit; all zero when the
     * baseline is flat at the data end, otherwise the negative
     * of the settled open trade strategy1dMa10Exit includes.
     */
    baselineMinusStrategy1dTrades: number;
    baselineMinusStrategy1dNetPointsAfter4: number;
    dataExtendsBeyond20261214: boolean;
    /** MA10 baseline re-run on bars through 2026-12-14 only. */
    through20261214: {
      cutoffDate: string;
      barCount: number;
      firstDate: string | null;
      lastDate: string | null;
      trades: number;
      grossPoints: number;
      netPointsAfter4: number;
      openAtEndExcluded: number;
      expectedTrades: number;
      expectedNetPointsAfter4Rounded: number;
      /** trades === 276 and round(netPointsAfter4) === 23831. */
      matchesExpected: boolean;
    };
  };
  notes: string;
}

/** Episode class of prev60mLowerWickSupport (main or control band). */
export type Prev60mLowerWickClass =
  | "aNotTouched"
  | "bTouchedHeld"
  | "cBroken";

/**
 * One executable version of prev60mLowerWickSupport over the
 * touched episodes of one band, in episode (time) order. Net
 * points subtract the flat 4-point round-trip cost; net% is
 * net points / entry price * 100 per trade. Win = net > 0.
 */
export interface Prev60mLowerWickExecutableStats {
  /** Touched episodes entered (touch-bar close entry). */
  trades: number;
  winCount: number;
  lossCount: number;
  zeroCount: number;
  /** Share of trades with net points > 0. */
  winRate: ThresholdShare;
  grossPoints: {
    mean: number | null;
    total: number;
  };
  netPoints: {
    mean: number | null;
    median: number | null;
    total: number;
  };
  netPct: {
    mean: number | null;
    median: number | null;
    /** Sum of per-trade net% (percentage points). */
    totalPctPoints: number;
  };
  /**
   * Largest peak-to-trough decline of the cumulative net-points
   * curve in episode order, starting at 0. peakEpisodeTime is
   * null when the peak is the starting 0 (peakIsStart); both
   * times are null when there is no drawdown / no trades.
   */
  maxDrawdown: {
    points: number | null;
    peakEpisodeTime: BarTime | null;
    peakIsStart: boolean;
    peakCumulativeNetPoints: number | null;
    troughEpisodeTime: BarTime | null;
    troughCumulativeNetPoints: number | null;
  };
  /**
   * Version 2 only (null for version 1): stop exits after the
   * entry bar, of which gapOpenExitCount filled at the stop
   * bar's open because it opened below the stop price.
   */
  stopExit: {
    count: number;
    shareOfTrades: ThresholdShare;
    gapOpenExitCount: number;
  } | null;
}

/** Touched-episode subset split by entry-bar break state. */
export interface Prev60mLowerWickEntrySubsetStats {
  trades: number;
  shareOfTouched: ThresholdShare;
  version2MeanNetPct: number | null;
  version2TotalNetPoints: number;
}

/**
 * Classification + executable statistics for one band (the main
 * previous-60m lower-wick band, or the control band shifted
 * down by one wick length L) over the identical included
 * episodes. Classification shares use episodes as denominator;
 * holdRate uses touched episodes.
 */
export interface Prev60mLowerWickBandStats {
  bandDefinition: string;
  episodes: number;
  classification: {
    aNotTouched: ThresholdShare;
    bTouchedHeld: ThresholdShare;
    cBroken: ThresholdShare;
  };
  touchedCount: number;
  touchRate: ThresholdShare;
  /** bTouchedHeld / touchedCount. */
  holdRate: ThresholdShare;
  /** First window 5m bar opens below the band bottom. */
  gapOpenBelowBandBottom: {
    count: number;
    shareOfEpisodes: ThresholdShare;
    classification: {
      aNotTouched: number;
      bTouchedHeld: number;
      cBroken: number;
    };
  };
  /** 1-based ordinal of the touch bar inside the window. */
  touchBarOrdinal: {
    count: number;
    mean: number | null;
    median: number | null;
    min: number | null;
    max: number | null;
  };
  executable: {
    /** Exit at the window's last 5m close. */
    version1WindowEndClose: Prev60mLowerWickExecutableStats;
    /** PrevLow (control: prevLow - L) stop after the entry bar. */
    version2Stop: Prev60mLowerWickExecutableStats;
    /** Touch bar itself already had low < band bottom. */
    entryBarAlreadyBroken: Prev60mLowerWickEntrySubsetStats;
    entryBarNotBroken: Prev60mLowerWickEntrySubsetStats;
  };
  /**
   * Version-2 profit concentration. Shares divide by the total
   * net points, so they are negative when that total is
   * negative (read the magnitude); null when the total is 0.
   */
  concentrationVersion2: {
    largestNetPoints: number | null;
    largestEpisodeTime: BarTime | null;
    largestShareOfTotalNetPct: number | null;
    top10NetPoints: number;
    top10ShareOfTotalNetPct: number | null;
    exTop10Trades: number;
    exTop10TotalNetPoints: number;
    exTop10MeanNetPct: number | null;
  };
}

/** One prev60mLowerWickSupport group row (main band). */
export interface Prev60mLowerWickGroupStats {
  key: string;
  label: string;
  definition: string;
  episodes: number;
  classification: {
    aNotTouched: number;
    bTouchedHeld: number;
    cBroken: number;
  };
  touchedCount: number;
  touchRate: ThresholdShare;
  /** bTouchedHeld / touchedCount. */
  holdRate: ThresholdShare;
  version1MeanNetPct: number | null;
  version2MeanNetPct: number | null;
  version2TotalNetPoints: number;
}

/** Spot-check of one known episode against its expected band. */
export interface Prev60mLowerWickSpotCheck {
  requestedTime: string;
  expectedBandBottom: number;
  expectedBandTop: number;
  found: boolean;
  included: boolean;
  exclusionReason: string | null;
  episodeTime: BarTime | null;
  prev60mTime: BarTime | null;
  prevOpen: number | null;
  prevClose: number | null;
  prevLow: number | null;
  bandBottom: number | null;
  bandTop: number | null;
  wickLength: number | null;
  matchesExpectedBand: boolean;
  windowBarCount: number | null;
  windowMinLow: number | null;
  windowMinLowTime: BarTime | null;
  classification: Prev60mLowerWickClass | null;
  touchBarTime: BarTime | null;
  touchBarOrdinal: number | null;
  entryPrice: number | null;
  entryBarAlreadyBroken: boolean | null;
  version1ExitPrice: number | null;
  version1NetPoints: number | null;
  version2ExitPrice: number | null;
  version2NetPoints: number | null;
  version2StopExit: boolean | null;
  version2GapOpenExit: boolean | null;
}

/**
 * Previous-60m lower-wick support test (prev60mLowerWickSupport)
 * over bars_60m episodes with bars_5m observation windows, plus
 * the shifted-down control band. See the module header.
 */
export interface Prev60mLowerWickSupportStats {
  coverage: {
    bars60m: {
      rawBarCount: number;
      deduplicatedBarCount: number;
      duplicateTimestampGroupCount: number;
      duplicateTimestampExtraCount: number;
      firstBar: BarTime | null;
      lastBar: BarTime | null;
    };
    bars5m: {
      rawBarCount: number;
      deduplicatedBarCount: number;
      duplicateTimestampGroupCount: number;
      duplicateTimestampExtraCount: number;
      firstBar: BarTime | null;
      lastBar: BarTime | null;
    };
  };
  costPointsPerTrade: number;
  exclusions: {
    /** Exact duplicate 60m timestamps removed (keep first). */
    duplicate60mRemoved: number;
    /** First deduplicated 60m bar has no predecessor. */
    noPrevious60m: number;
    /** Wick length L exactly 0. */
    zeroLengthWick: number;
    /** Wick length L < 0 (anomalous prev bar; excluded too). */
    negativeLengthWick: number;
    /** L > 0 but no 5m bar starts in the 60m window. */
    zeroWindowBars: number;
    includedEpisodes: number;
  };
  /**
   * Window 5m-bar counts over the L > 0 candidates (included +
   * zero-window excluded), so exactly12 + fewerThan12 + zero
   * reconciles with that candidate count.
   */
  windowBarCountDistribution: {
    candidateEpisodes: number;
    exactly12: number;
    fewerThan12: number;
    zero: number;
    moreThan12: number;
    min: number | null;
    max: number | null;
    byCount: { windowBars: number; count: number }[];
  };
  main: Prev60mLowerWickBandStats;
  controlShiftedDownOneL: Prev60mLowerWickBandStats;
  comparison: {
    /** Main minus control, percentage points unless noted. */
    mainMinusControl: {
      touchRatePctPoints: number;
      holdRatePctPoints: number;
      version1MeanNetPctPoints: number | null;
      version2MeanNetPctPoints: number | null;
      version2MeanNetPoints: number | null;
    };
  };
  groups: {
    /** By L / prevClose * 100: <0.1% / 0.1-0.3% / >0.3%. */
    wickLengthPct: Prev60mLowerWickGroupStats[];
    /** By episode start Taipei calendar year. */
    eras: Prev60mLowerWickGroupStats[];
    outsideEraEpisodes: number;
    /** Same session key vs cross-session predecessor. */
    sessionRelation: Prev60mLowerWickGroupStats[];
  };
  spotChecks: Prev60mLowerWickSpotCheck[];
  reconciliation: {
    rawBars60m: number;
    duplicate60mRemoved: number;
    deduplicatedBars60m: number;
    noPrevious60m: number;
    zeroOrNegativeLengthWick: number;
    zeroWindowBars: number;
    includedEpisodes: number;
    /** noPrevious + zeroOrNegative + zeroWindow + included. */
    deduplicatedEquationSum: number;
    deduplicatedMatches: boolean;
    /** duplicateRemoved + deduplicatedEquationSum. */
    rawEquationSum: number;
    rawMatches: boolean;
    classificationTotal: number;
    classificationMatchesIncluded: boolean;
    controlClassificationTotal: number;
    controlClassificationMatchesIncluded: boolean;
    wickLengthGroupTotal: number;
    wickLengthGroupsMatchIncluded: boolean;
    eraGroupTotal: number;
    eraPlusOutsideMatchesIncluded: boolean;
    sessionGroupTotal: number;
    sessionGroupsMatchIncluded: boolean;
    windowDistributionTotal: number;
    windowDistributionMatchesCandidates: boolean;
  };
  notes: string;
}

/** One row of the filter60m duration distribution (1..10, then 11+). */
export interface Filter60mDurationRow {
  /** "1".."10" for exact durations, "11+" for the merged tail. */
  label: string;
  /** Exact durationBars for rows 1..10; null for the 11+ row. */
  durationBars: number | null;
  count: number;
  /** Share of the group count, 0..1 and as a percentage. */
  share: number;
  sharePct: number;
  cumulativeCount: number;
  cumulativeShare: number;
  cumulativeSharePct: number;
}

/**
 * Aggregate statistics for one filter60m group (retained,
 * condition-failed, or a sensitivity subset) over the identical
 * 5m events. Internal shares use the group count as denominator;
 * shareOfOriginalSignals uses all 5m signals.
 */
export interface Filter60mGroupStats {
  count: number;
  shareOfOriginalSignals: ThresholdShare;
  trueBreakdowns: number;
  trueBreakdownShare: ThresholdShare;
  forcedBreakdowns: number;
  forcedBreakdownShare: ThresholdShare;
  durationBars: {
    mean: number | null;
    median: number | null;
    p25: number | null;
    p75: number | null;
    p90: number | null;
    max: number | null;
    /** Exact rows 1..10 plus a merged 11+ row. */
    distribution: Filter60mDurationRow[];
  };
  /** Range-high gain% (signal bar to bar before the break). */
  rangeGainPct: {
    mean: number | null;
    median: number | null;
    p75: number | null;
    p90: number | null;
    atLeast0_5Pct: ThresholdShare;
    atLeast1Pct: ThresholdShare;
  };
  /** Breakdown-close gain% (forced: session last close). */
  exitCloseGainPct: {
    mean: number | null;
    median: number | null;
    p25: number | null;
    p75: number | null;
    p90: number | null;
    positive: ThresholdShare;
    atLeast0_5Pct: ThresholdShare;
  };
}

/**
 * 5m entry filter requiring the previous completed 60m bar to
 * close above its MAXMA60. retained + filteredOut (condition
 * failed) + warmupExcludedCount = originalSignals.
 */
export interface Filter60mStats {
  originalSignals: number;
  /** Previous 60m close > its MAXMA60 (strict). */
  retained: Filter60mGroupStats;
  /**
   * Previous 60m bar exists with MAXMA60 defined but close <=
   * MAXMA60. Warm-up exclusions are NOT in this group.
   */
  filteredOut: Filter60mGroupStats;
  /**
   * Signals excluded because the previous 60m bar is missing or
   * its MAXMA60 is still in the 20-bar warm-up.
   */
  warmupExcludedCount: number;
  warmupExcludedShare: ThresholdShare;
  /** filteredOut.count + warmupExcludedCount. */
  notRetainedCount: number;
  /**
   * Sensitivity: retained and the previous 60m bar is in the
   * same session instance as the containing 60m bar (signals in
   * a session's first 60m interval are excluded).
   */
  sameSession: Filter60mGroupStats;
  /**
   * Sensitivity: retained and the 60m bar before the previous
   * one also closes above its MAXMA60 (two consecutive bars).
   */
  twoConsecutive: Filter60mGroupStats;
  /** Timestamp validation of the 5m-signal to 60m alignment. */
  alignment: {
    /** "s" = stored bucket-key alignment; "ts" = timestamp fallback. */
    mode: "s" | "ts";
    signalsChecked: number;
    containing60mFoundCount: number;
    containing60mMissingCount: number;
    /** Containing interval [ts60, ts60+60m) contains the signal start. */
    containingIntervalContainsSignalCount: number;
    containingIntervalMismatchCount: number;
    previous60mFoundCount: number;
    noPrevious60mCount: number;
    /** Previous interval ends at or before the signal start (ts). */
    previousIntervalEndsAtOrBeforeSignalStartCount: number;
    /**
     * Previous interval does not end before the signal start by
     * wall-clock ts (duplicate session copies, where the sequence
     * predecessor is the original copy's last bar).
     */
    previousIntervalNotBeforeSignalCount: number;
    /** Previous bar is the immediately preceding 60m bucket. */
    previousIsImmediatePrecedingBucketCount: number;
    /** Previous bar is an earlier bucket (session gap / missing bar). */
    previousIsEarlierBucketCount: number;
    previousSameSessionCount: number;
    previousCrossSessionCount: number;
  };
}

/**
 * Aggregate statistics for one prev60mStrata group (a zone, a
 * distance bin, or all classified signals). Percentage fields are
 * in percent units (0.091 means 0.091%); means/medians are null for
 * an empty group, shares are 0.
 */
export interface Prev60mStratumStats {
  count: number;
  /** count / classified signals, as a percentage. */
  shareOfClassifiedPct: number;
  /** count / all 5m signals (including warm-up exclusions), %. */
  shareOfTotalPct: number;
  /** Experienced bars until breakdown (session-forced caliber). */
  durationMean: number | null;
  durationMedian: number | null;
  /** Share with durationBars === 1, as a percentage. */
  oneBarPct: number;
  /** Range-high gain% (signal bar to bar before the break). */
  maxGainMeanPct: number | null;
  maxGainMedianPct: number | null;
  /** Share with range-high gain >= 0.5%, as a percentage. */
  maxGainGe05Pct: number;
  /** Breakdown-close gain% (forced: session last close). */
  exitCloseGainMeanPct: number | null;
  exitCloseGainMedianPct: number | null;
  /** Share with breakdown-close gain > 0, as a percentage. */
  exitClosePositivePct: number;
  /** Share with breakdown-close gain >= 0.5%, as a percentage. */
  exitCloseGe05Pct: number;
  /** exitCloseGainMeanPct minus the flat 0.03% cost. */
  netMeanPct: number | null;
}

/** One of the six r = previous-60m close / MAXMA60 - 1 bins. */
export interface Prev60mDistanceBinStats extends Prev60mStratumStats {
  key: string;
  label: string;
  definition: string;
}

/**
 * The identical 5m signals stratified by the previous completed
 * 60m bar's position (same alignment and warm-up exclusion as
 * filter60m). classified + warmupExcluded = totalSignals.
 */
export interface Prev60mStrataStats {
  totalSignals: number;
  /** Previous 60m bar missing or MINMA60/MAXMA60 in warm-up. */
  warmupExcluded: number;
  classified: number;
  /** All classified signals, unstratified. */
  overallClassified: Prev60mStratumStats;
  zones: {
    /** Previous 60m close < MINMA60. */
    belowMin: Prev60mStratumStats;
    /** MINMA60 <= previous 60m close <= MAXMA60. */
    inBand: Prev60mStratumStats;
    /** Previous 60m close > MAXMA60 (= filter60m retained). */
    aboveMax: Prev60mStratumStats;
  };
  /** Six distance bins in ascending r order. */
  distanceBins: Prev60mDistanceBinStats[];
  reconciliation: {
    zoneTotal: number;
    zoneTotalMatchesClassified: boolean;
    distanceBinTotal: number;
    distanceBinTotalMatchesClassified: boolean;
    aboveMaxCount: number;
    filter60mRetainedCount: number;
    aboveMaxMatchesFilter60mRetained: boolean;
    belowMinPlusInBandCount: number;
    filter60mFilteredOutCount: number;
    belowMinPlusInBandMatchesFilter60mFilteredOut: boolean;
    positiveDistanceBinsCount: number;
    positiveDistanceBinsMatchAboveMax: boolean;
    classifiedPlusWarmupExcluded: number;
    totalSignals: number;
    classifiedPlusWarmupMatchesTotalSignals: boolean;
  };
  notes: string;
}

/**
 * One filter60mMinma group: the filter60m group statistics plus
 * the breakdown-close mean net of the flat 0.03% cost.
 */
export interface Filter60mMinmaGroupStats
  extends Omit<Filter60mGroupStats, "exitCloseGainPct"> {
  exitCloseGainPct: Filter60mGroupStats["exitCloseGainPct"] & {
    /** exitCloseGainPct.mean minus 0.03 (% units). */
    netMeanPct: number | null;
  };
}

/**
 * 5m entry filter requiring the previous completed 60m bar to
 * close above its MINMA60 (strict), same alignment/warm-up as
 * filter60m. retained + filteredOut (condition failed, close <=
 * MINMA60) + warmupExcludedCount = originalSignals; warm-up
 * exclusions count as not retained (notRetainedCount).
 */
export interface Filter60mMinmaStats {
  originalSignals: number;
  /** Previous 60m close > MINMA60 (strict). */
  retained: Filter60mMinmaGroupStats;
  /** MINMA60 defined but previous 60m close <= MINMA60. */
  filteredOut: Filter60mMinmaGroupStats;
  warmupExcludedCount: number;
  warmupExcludedShare: ThresholdShare;
  /** filteredOut.count + warmupExcludedCount. */
  notRetainedCount: number;
  notes: string;
}

/**
 * Classified 5m signals split by the previous 60m close against
 * its MINMA60/MAXMA60 band. Warm-up exclusions are counted
 * separately, never inside a band.
 */
export interface Filter60mBandsStats {
  totalSignals: number;
  classified: number;
  warmupExcludedCount: number;
  /** Previous 60m close > MAXMA60 (= filter60m retained). */
  aboveMax: Prev60mStratumStats;
  /** MINMA60 < previous 60m close <= MAXMA60. */
  betweenMinMax: Prev60mStratumStats;
  /** Previous 60m close <= MINMA60 (boundary included here). */
  belowOrEqualMin: Prev60mStratumStats;
  reconciliation: {
    bandTotal: number;
    bandTotalMatchesClassified: boolean;
    aboveMaxCount: number;
    filter60mRetainedCount: number;
    aboveMaxMatchesFilter60mRetained: boolean;
    aboveMaxPlusBetweenCount: number;
    filter60mMinmaRetainedCount: number;
    aboveMaxPlusBetweenMatchesFilter60mMinmaRetained: boolean;
    belowOrEqualMinCount: number;
    filter60mMinmaFilteredOutCount: number;
    belowOrEqualMinMatchesFilter60mMinmaFilteredOut: boolean;
    classifiedPlusWarmupExcluded: number;
    totalSignals: number;
    classifiedPlusWarmupMatchesTotalSignals: boolean;
  };
  notes: string;
}

export interface CrossUpStats {
  coverage: {
    barCount: number;
    firstBar: BarTime | null;
    lastBar: BarTime | null;
  };
  sessionValidation: SessionValidation;
  signals: number;
  completedCount: number;
  trueBreakdowns: number;
  forcedBreakdowns: number;
  excludedCrossSessionSignals: number;
  censored: number;
  durationBars: {
    mean: number | null;
    median: number | null;
    p25: number | null;
    p75: number | null;
    p90: number | null;
    max: number | null;
    bins: BinShare[];
  };
  gainPct: {
    mean: number | null;
    median: number | null;
    p25: number | null;
    p75: number | null;
    p90: number | null;
    p95: number | null;
    max: number | null;
    bins: BinShare[];
    atLeast0_5Pct: ThresholdShare;
    atLeast1Pct: ThresholdShare;
  };
  durationGainBins: {
    label: string;
    count: number;
    gainPctMedian: number | null;
    gainPctMean: number | null;
  }[];
  /**
   * Second variant over the identical events: gain from the
   * breakdown bar's close (forced: the session's last bar's close)
   * instead of the range high. Can be negative.
   */
  exitCloseGainPct: {
    mean: number | null;
    median: number | null;
    p10: number | null;
    p25: number | null;
    p75: number | null;
    p90: number | null;
    p95: number | null;
    min: number | null;
    max: number | null;
    positive: ThresholdShare;
    zero: ThresholdShare;
    negative: ThresholdShare;
    bins: BinShare[];
    atLeast0_5Pct: ThresholdShare;
    durationBins: {
      label: string;
      count: number;
      gainPctMedian: number | null;
      gainPctMean: number | null;
      positive: ThresholdShare;
    }[];
    byEndKind: {
      trueBreakdown: {
        count: number;
        gainPctMedian: number | null;
        gainPctMean: number | null;
        positive: ThresholdShare;
      };
      forcedBreakdown: {
        count: number;
        gainPctMedian: number | null;
        gainPctMean: number | null;
        positive: ThresholdShare;
      };
    };
    specificEvent: {
      requestedTime: string;
      isSignal: boolean;
      gainPct: number | null;
      endKind: BreakdownKind | null;
      endTime: BarTime | null;
    };
  };
  /**
   * Delayed-entry (hold-confirmation) variant for delays 0..5 bars;
   * delay 0 reproduces exitCloseGainPct over all signals. See the
   * module header for the exact caliber.
   */
  delayedEntry: {
    originalSignals: number;
    delays: DelayedEntryDelayStats[];
  };
  /**
   * Trailing-stop exit variant over all signals (each an
   * independent episode entered at the signal close), variants
   * A/B x six distances, conservative caliber, plus the optimistic
   * same-bar sensitivity. See the module header for the caliber.
   */
  trailingExit: {
    signals: number;
    /** Flat round-trip cost subtracted for netMeanAfterCostPct. */
    costPct: number;
    distancesPct: number[];
    variants: TrailingExitVariantStats[];
    optimisticSensitivity: {
      exitPriceLogic: string;
      variants: {
        variant: "A" | "B";
        label: string;
        distances: TrailingOptimisticDistanceStats[];
      }[];
    };
  };
  /**
   * Exact per-bar duration distribution (durationBars = 1..max)
   * over the same session-forced events as durationBars.
   */
  durationExact: {
    total: number;
    maxDurationBars: number | null;
    rows: DurationExactRow[];
  };
  /**
   * Same-caliber duration distribution over the full 60m sequence
   * (bars_60m); empty when no 60m bars are supplied.
   */
  duration60m: Duration60mStats;
  /**
   * Next-bar break probability on 60m under three candidate
   * calibers (cross-up signal / all above MAXMA / consecutive
   * above MAXMA); empty when no 60m bars are supplied. See the
   * module header.
   */
  nextBarBreak60m: NextBarBreak60mStats;
  /**
   * 60m cross-up strategy backtest (entry at signal close, MA10
   * take-profit exit, fixed-stop variants A/B/C, positions held
   * across sessions); empty when no 60m bars are supplied. See
   * the module header.
   */
  strategy60mMa10Exit: Strategy60mMa10ExitStats;
  /**
   * Robustness breakdown of strategy60mMa10Exit variant A over
   * the identical trades (eras / years / concentration /
   * gap-through-stop / entry session / cost sensitivity).
   */
  strategy60mMa10ExitRobustness: Strategy60mMa10ExitRobustnessStats;
  /**
   * Close-confirmed-stop variants B2 (entry MAXMA) / A2 (entry
   * MINMA) of the 60m strategy; see the module header.
   */
  strategy60mMa10ExitCloseStop: Strategy60mMa10ExitCloseStopStats;
  /**
   * True re-runs of variant A under night-only entry and/or
   * session-end forced exit, with the unchanged baselineA for
   * comparison; see the module header.
   */
  strategy60mMa10ExitVariants: Strategy60mMa10ExitVariantsStats;
  /**
   * Points P&L (exit - entry per trade) for variant A and the
   * nightOnly re-run over their identical trades; see the
   * module header.
   */
  strategy60mMa10ExitPoints: Strategy60mMa10ExitPointsStats;
  /**
   * Robustness breakdown of the nightOnly re-run over its
   * identical trades, points-first (eras / years / concentration
   * / gap-through-stop / drawdown pain / losing streaks).
   */
  strategy60mMa10ExitNightOnlyRobustness: Strategy60mMa10ExitNightOnlyRobustnessStats;
  /**
   * Daily-bar variant A over bars_1d (same rules as the 60m
   * variant A, daily MA5/MA10/MA20, no session split); empty
   * when no daily bars are supplied. See the module header.
   */
  strategy1dMa10Exit: Strategy1dMa10ExitStats;
  /**
   * Same-capital (1x notional) comparison of the daily variant
   * A strategy (cost A 4 points/entry, cost B 0.03%) against
   * buy & hold on the identical daily sequence, plus the
   * drawdown-matched leveraged cost-A curve; empty when no
   * daily bars are supplied. See the module header.
   */
  capitalComparison: CapitalComparisonStats;
  /**
   * Daily variant A plus symmetric short side over bars_1d:
   * pure long / pure short / combined state machine, each with
   * signed gain% and points statistics and the same-capital
   * 1x-notional curve, plus the pure-short era split and
   * combined-vs-pure / combined-vs-long-only differences;
   * empty when no daily bars are supplied. See module header.
   */
  strategy1dLongShort: Strategy1dLongShortStats;
  /**
   * Daily exit-line sweep + split exits over bars_1d: seven
   * true re-runs of daily variant A (exit below MA5 / MA10 /
   * MA20 / MAXMA / MINMA, plus split MA10->MA20 and
   * MA10->MINMA), closed trades only with any open-at-end
   * position reported separately; empty when no daily bars
   * are supplied. See the module header.
   */
  dailyExitSweep: DailyExitSweepStats;
  /**
   * Previous-60m lower-wick band support test over bars_60m
   * episodes observed on bars_5m, with a control band shifted
   * down by one wick length; empty when no 60m/5m bars are
   * supplied. See the module header.
   */
  prev60mLowerWickSupport: Prev60mLowerWickSupportStats;
  /**
   * 5m signals additionally filtered by the previous completed
   * 60m bar closing above its MAXMA60, with same-session and
   * two-consecutive sensitivities. See the module header.
   */
  filter60m: Filter60mStats;
  /**
   * The identical 5m signals stratified by the previous completed
   * 60m bar's close versus its MINMA60/MAXMA60 band and by the
   * signed distance r = close / MAXMA60 - 1. See the module header.
   */
  prev60mStrata: Prev60mStrataStats;
  /**
   * Same previous-60m alignment as filter60m, entry condition
   * relaxed to previous 60m close > MINMA60. See module header.
   */
  filter60mMinma: Filter60mMinmaStats;
  /**
   * Classified signals split into previous-60m close above
   * MAXMA60 / between MINMA60 and MAXMA60 / at or below MINMA60.
   */
  filter60mBands: Filter60mBandsStats;
  correlation: {
    pearson: number | null;
    spearman: number | null;
  };
  specificEvent: SpecificEvent;
  sensitivity: {
    /** Night session additionally cut at midnight. */
    midnightSplit: {
      signals: number;
      trueBreakdowns: number;
      forcedBreakdowns: number;
      excludedCrossSessionSignals: number;
      censored: number;
      durationBarsMedian: number | null;
      durationBarsMean: number | null;
      gainPctMedian: number | null;
    };
  };
  extremes: {
    maxDuration: ExtremeEvent | null;
    maxGainPct: ExtremeEvent | null;
  };
  indicatorSegmentBehavior: string;
  method: {
    sequence: string;
    session: string;
    signal: string;
    break: string;
    gainPct: string;
    exitCloseGainPct: string;
    delayedEntry: string;
    trailingExit: string;
    durationExact: string;
    duration60m: string;
    nextBarBreak60m: string;
    strategy60mMa10Exit: string;
    strategy60mMa10ExitRobustness: string;
    strategy60mMa10ExitCloseStop: string;
    strategy60mMa10ExitVariants: string;
    strategy60mMa10ExitPoints: string;
    strategy60mMa10ExitNightOnlyRobustness: string;
    strategy1dMa10Exit: string;
    capitalComparison: string;
    strategy1dLongShort: string;
    dailyExitSweep: string;
    prev60mLowerWickSupport: string;
    filter60m: string;
    percentile: string;
    binShareDenominator: string;
  };
}

const INDICATOR_SEGMENT_BEHAVIOR =
  "介面 5 分 K 指標（computeIndicators）對已載入 K 棒計算 MA5/MA10/MA20 與 MAXMA：跨交易日、跨夜盤/日盤不重置；但相鄰交易日間隔超過 16 個日曆天時會切分 segment 並重新暖身（MAXMA 需該段 20 根 K 才有值），且已載入視窗起點前 19 根同樣無 MAXMA。本統計不採分段行為，固定以全期 bars_5m 連續序列計算，MA 跨日/跨盤別不重置（session 切分只影響訊號資格與跌破判定，不影響 MA）。";

// The specific signal bar asked about: 2025-04-10 01:10 Asia/Taipei
// (2025-04-09 17:10 UTC).
const SPECIFIC_EVENT_TS = Date.UTC(2025, 3, 9, 17, 10, 0);
const SPECIFIC_EVENT_LABEL = "2025-04-10 01:10:00 Asia/Taipei";

const taipeiFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Taipei",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/** Format an epoch-ms instant as "YYYY-MM-DD HH:mm:ss Asia/Taipei". */
export function formatTaipei(tsMs: number): string {
  const parts = new Map(
    taipeiFormatter.formatToParts(new Date(tsMs)).map((p) => [p.type, p.value]),
  );
  return (
    `${parts.get("year")}-${parts.get("month")}-${parts.get("day")} ` +
    `${parts.get("hour")}:${parts.get("minute")}:${parts.get("second")} Asia/Taipei`
  );
}

function barTime(bar: CrossUpBar): BarTime {
  return { epochSec: bar.ts / 1000, taipei: formatTaipei(bar.ts) };
}

// Asia/Taipei is UTC+8 year-round for the whole data range, so local
// wall-clock fields come from shifting by 8h and reading UTC fields.
const TAIPEI_OFFSET_MS = 8 * 3600 * 1000;

function taipeiDateAndMinute(tsMs: number): { date: string; minuteOfDay: number } {
  const d = new Date(tsMs + TAIPEI_OFFSET_MS);
  const pad = (v: number) => String(v).padStart(2, "0");
  return {
    date: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    minuteOfDay: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}

function previousDate(date: string): string {
  const [y = 1970, m = 1, d = 1] = date.split("-").map(Number);
  const prev = new Date(Date.UTC(y, m - 1, d) - 86400000);
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${prev.getUTCFullYear()}-${pad(prev.getUTCMonth() + 1)}-${pad(prev.getUTCDate())}`;
}

export type SessionKind = "day" | "night" | "anomaly";

// Bar start windows (Taipei minute of day, inclusive): day session
// 08:45-13:40, night evening 15:00-23:55, night early morning
// 00:00-04:55.
const DAY_START_MIN = 8 * 60 + 45;
const DAY_END_MIN = 13 * 60 + 40;
const NIGHT_EVENING_START_MIN = 15 * 60;
const NIGHT_MORNING_END_MIN = 4 * 60 + 55;

/**
 * Session key for one bar start time. With splitMidnight, the night
 * evening and early morning get different keys (NE/NM) instead of
 * sharing one night-session key (N).
 */
export function sessionKeyOf(
  tsMs: number,
  splitMidnight = false,
): { key: string; kind: SessionKind } {
  const { date, minuteOfDay } = taipeiDateAndMinute(tsMs);
  if (minuteOfDay >= DAY_START_MIN && minuteOfDay <= DAY_END_MIN) {
    return { key: `D${date}`, kind: "day" };
  }
  if (minuteOfDay >= NIGHT_EVENING_START_MIN) {
    return { key: splitMidnight ? `NE${date}` : `N${date}`, kind: "night" };
  }
  if (minuteOfDay <= NIGHT_MORNING_END_MIN) {
    return {
      key: splitMidnight ? `NM${date}` : `N${previousDate(date)}`,
      kind: "night",
    };
  }
  return { key: `X${date}-${minuteOfDay}`, kind: "anomaly" };
}

interface SessionAssignment {
  /** Session instance id per bar, increasing in sequence order. */
  ids: Int32Array;
  sessions: { kind: SessionKind; barCount: number }[];
  duplicateCopies: number;
  anomalyBarCount: number;
  anomalyFirstTs: number | null;
  anomalyLastTs: number | null;
}

/**
 * Assign each bar to a session instance. A new instance starts when
 * the session key changes, when the bar is an anomaly (each anomaly
 * bar is its own session), or when the timestamp does not advance
 * past the previous bar's (a duplicated session copy stored under a
 * later trading day).
 */
function assignSessions(bars: CrossUpBar[], splitMidnight: boolean): SessionAssignment {
  const ids = new Int32Array(bars.length);
  const sessions: { kind: SessionKind; barCount: number }[] = [];
  let duplicateCopies = 0;
  let anomalyBarCount = 0;
  let anomalyFirstTs: number | null = null;
  let anomalyLastTs: number | null = null;
  let prevKey: string | null = null;
  let prevTs: number | null = null;
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    if (!bar) continue;
    const { key, kind } = sessionKeyOf(bar.ts, splitMidnight);
    const timeWentBackwards = prevTs !== null && bar.ts <= prevTs;
    const startsNew =
      prevKey === null || key !== prevKey || kind === "anomaly" || timeWentBackwards;
    if (startsNew) {
      if (key === prevKey && timeWentBackwards && kind !== "anomaly") {
        duplicateCopies++;
      }
      sessions.push({ kind, barCount: 0 });
    }
    const current = sessions[sessions.length - 1];
    if (current) current.barCount++;
    ids[i] = sessions.length - 1;
    if (kind === "anomaly") {
      anomalyBarCount++;
      if (anomalyFirstTs === null) anomalyFirstTs = bar.ts;
      anomalyLastTs = bar.ts;
    }
    prevKey = key;
    prevTs = bar.ts;
  }
  return { ids, sessions, duplicateCopies, anomalyBarCount, anomalyFirstTs, anomalyLastTs };
}

/** MAXMA per bar (null during the 20-bar warm-up), rolling sums. */
export function maxMaSeries(closes: number[]): (number | null)[] {
  const out: (number | null)[] = new Array(closes.length).fill(null);
  let sum5 = 0;
  let sum10 = 0;
  let sum20 = 0;
  for (let i = 0; i < closes.length; i++) {
    const c = closes[i] ?? 0;
    sum5 += c;
    sum10 += c;
    sum20 += c;
    if (i >= 5) sum5 -= closes[i - 5] ?? 0;
    if (i >= 10) sum10 -= closes[i - 10] ?? 0;
    if (i >= 20) sum20 -= closes[i - 20] ?? 0;
    if (i >= 19) out[i] = Math.max(sum5 / 5, sum10 / 10, sum20 / 20);
  }
  return out;
}

/** MINMA per bar (null during the 20-bar warm-up), rolling sums. */
export function minMaSeries(closes: number[]): (number | null)[] {
  const out: (number | null)[] = new Array(closes.length).fill(null);
  let sum5 = 0;
  let sum10 = 0;
  let sum20 = 0;
  for (let i = 0; i < closes.length; i++) {
    const c = closes[i] ?? 0;
    sum5 += c;
    sum10 += c;
    sum20 += c;
    if (i >= 5) sum5 -= closes[i - 5] ?? 0;
    if (i >= 10) sum10 -= closes[i - 10] ?? 0;
    if (i >= 20) sum20 -= closes[i - 20] ?? 0;
    if (i >= 19) out[i] = Math.min(sum5 / 5, sum10 / 10, sum20 / 20);
  }
  return out;
}

export type Prev60mZone = "belowMin" | "inBand" | "aboveMax";

/**
 * Zone of the previous 60m close against its own MINMA60/MAXMA60
 * band; a close exactly on either boundary is inBand.
 */
export function classifyPrev60mZone(
  close: number,
  minMa60: number,
  maxMa60: number,
): Prev60mZone {
  if (close < minMa60) return "belowMin";
  if (close > maxMa60) return "aboveMax";
  return "inBand";
}

/**
 * Distance-bin index (0..5) for r = close / MAXMA60 - 1 as a
 * fraction: r < -1%, [-1%, -0.5%), [-0.5%, -0.2%), [-0.2%, 0],
 * (0, +0.2%], r > +0.2%. The two positive bins therefore sum to
 * the aboveMax zone.
 */
export function prev60mDistanceBinIndex(r: number): number {
  if (r < -0.01) return 0;
  if (r < -0.005) return 1;
  if (r < -0.002) return 2;
  if (r <= 0) return 3;
  if (r <= 0.002) return 4;
  return 5;
}

export type Filter60mBand = "aboveMax" | "betweenMinMax" | "belowOrEqualMin";

/**
 * Band of the previous 60m close for filter60mBands: above
 * MAXMA60, strictly above MINMA60 up to and including MAXMA60,
 * or at/below MINMA60 (the MINMA60 boundary fails the strict
 * close > MINMA60 filter, so it belongs to the last band).
 */
export function classifyFilter60mBand(
  close: number,
  minMa60: number,
  maxMa60: number,
): Filter60mBand {
  if (close > maxMa60) return "aboveMax";
  if (close > minMa60) return "betweenMinMax";
  return "belowOrEqualMin";
}

interface CompletedEvent {
  signalIndex: number;
  /** Break index j; equals bars.length for a forced break at data end. */
  endIndex: number;
  /** First index after the signal's session (session end, exclusive). */
  sessionEndIndex: number;
  endKind: BreakdownKind;
  durationBars: number;
  rangeHigh: number;
  gainPct: number;
  /** Breakdown exit price: break bar close, or session last close. */
  exitClose: number;
  /** Gain from the breakdown bar's close (forced: session last close). */
  exitCloseGainPct: number;
}

interface EventScan {
  signals: number;
  trueBreakdowns: number;
  forcedBreakdowns: number;
  excludedCrossSessionSignals: number;
  completed: CompletedEvent[];
  bySignalIndex: Map<number, CompletedEvent>;
  /** Max high over bars lo..hi inclusive (segment-tree query). */
  rangeMaxHigh: (lo: number, hi: number) => number;
}

/**
 * Find signals and resolve each one's breakdown under one session
 * assignment. A signal whose session ends before any true breakdown
 * is force-broken at the session end, so every signal completes.
 */
function scanEvents(
  bars: CrossUpBar[],
  maxMa: (number | null)[],
  sessionIds: Int32Array,
): EventScan {
  const n = bars.length;
  // nextBelow[i] = first index j > i with close[j] < MAXMA[j], or -1.
  const nextBelow = new Int32Array(n).fill(-1);
  let next = -1;
  for (let i = n - 1; i >= 0; i--) {
    nextBelow[i] = next;
    const m = maxMa[i];
    const bar = bars[i];
    if (m !== null && m !== undefined && bar && bar.c < m) next = i;
  }
  // sessionEndExclusive[i] = first index after i's session, or n.
  const sessionEndExclusive = new Int32Array(n).fill(n);
  for (let i = n - 2; i >= 0; i--) {
    sessionEndExclusive[i] =
      sessionIds[i] === sessionIds[i + 1] ? (sessionEndExclusive[i + 1] ?? n) : i + 1;
  }

  // Iterative segment tree over highs for range-max queries, so the
  // scan stays O((n + signals) log n).
  let size = 1;
  while (size < n) size *= 2;
  const tree = new Float64Array(size * 2).fill(-Infinity);
  for (let i = 0; i < n; i++) tree[size + i] = bars[i]?.h ?? -Infinity;
  for (let i = size - 1; i > 0; i--) {
    tree[i] = Math.max(tree[i * 2] ?? -Infinity, tree[i * 2 + 1] ?? -Infinity);
  }
  const rangeMaxHigh = (lo: number, hi: number): number => {
    let l = lo + size;
    let r = hi + size;
    let best = -Infinity;
    while (l <= r) {
      if (l % 2 === 1) best = Math.max(best, tree[l++] ?? -Infinity);
      if (r % 2 === 0) best = Math.max(best, tree[r--] ?? -Infinity);
      l = Math.floor(l / 2);
      r = Math.floor(r / 2);
    }
    return best;
  };

  let signals = 0;
  let trueBreakdowns = 0;
  let forcedBreakdowns = 0;
  let excludedCrossSessionSignals = 0;
  const completed: CompletedEvent[] = [];
  const bySignalIndex = new Map<number, CompletedEvent>();
  for (let i = 1; i < n; i++) {
    const m = maxMa[i];
    const mPrev = maxMa[i - 1];
    const bar = bars[i];
    const prev = bars[i - 1];
    if (
      m === null || m === undefined ||
      mPrev === null || mPrev === undefined ||
      !bar || !prev
    ) {
      continue;
    }
    if (!(bar.c > m && prev.c < mPrev)) continue;
    if (sessionIds[i] !== sessionIds[i - 1]) {
      excludedCrossSessionSignals++;
      continue;
    }
    signals++;
    const sessionEnd = sessionEndExclusive[i] ?? n;
    const jTrue = nextBelow[i] ?? -1;
    const isTrue = jTrue >= 0 && jTrue < sessionEnd;
    const j = isTrue ? jTrue : sessionEnd;
    if (isTrue) trueBreakdowns++;
    else forcedBreakdowns++;
    const rangeHigh = rangeMaxHigh(i, j - 1);
    // Exit-close variant: true breakdown exits at the break bar's
    // close; forced breakdown exits at the session's last bar's
    // close (bar j-1), never the next session's first bar.
    const exitClose = isTrue ? (bars[j]?.c ?? bar.c) : (bars[j - 1]?.c ?? bar.c);
    const event: CompletedEvent = {
      signalIndex: i,
      endIndex: j,
      sessionEndIndex: sessionEnd,
      endKind: isTrue ? "trueBreakdown" : "forcedBreakdown",
      durationBars: j - i,
      rangeHigh,
      gainPct: (rangeHigh / bar.c - 1) * 100,
      exitClose,
      exitCloseGainPct: (exitClose / bar.c - 1) * 100,
    };
    completed.push(event);
    bySignalIndex.set(i, event);
  }
  return {
    signals,
    trueBreakdowns,
    forcedBreakdowns,
    excludedCrossSessionSignals,
    completed,
    bySignalIndex,
    rangeMaxHigh,
  };
}

/** Type-7 (linear interpolation) percentile of an ascending array. */
export function percentileType7(sortedAsc: number[], p: number): number | null {
  const n = sortedAsc.length;
  if (n === 0) return null;
  if (n === 1) return sortedAsc[0] ?? null;
  const h = (n - 1) * p;
  const lo = Math.floor(h);
  const hi = Math.ceil(h);
  const loVal = sortedAsc[lo] ?? 0;
  const hiVal = sortedAsc[hi] ?? loVal;
  return loVal + (hiVal - loVal) * (h - lo);
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function sortedCopy(values: number[]): number[] {
  return [...values].sort((a, b) => a - b);
}

export interface BinDef {
  label: string;
  /** Inclusive lower bound (-Infinity for the first bin). */
  min: number;
  /** Exclusive upper bound (Infinity for the last bin). */
  max: number;
}

/** Left-inclusive, right-exclusive bin counts with completed shares. */
export function binShares(values: number[], bins: BinDef[]): BinShare[] {
  const total = values.length;
  return bins.map((bin) => {
    let count = 0;
    for (const v of values) {
      if (v >= bin.min && v < bin.max) count++;
    }
    const share = total > 0 ? count / total : 0;
    return { label: bin.label, count, share, sharePct: share * 100 };
  });
}

const DURATION_BINS: BinDef[] = [
  { label: "1", min: 1, max: 2 },
  { label: "2", min: 2, max: 3 },
  { label: "3", min: 3, max: 4 },
  { label: "4", min: 4, max: 5 },
  { label: "5", min: 5, max: 6 },
  { label: "6-10", min: 6, max: 11 },
  { label: "11-20", min: 11, max: 21 },
  { label: "21-50", min: 21, max: 51 },
  { label: "51-100", min: 51, max: 101 },
  { label: ">100", min: 101, max: Infinity },
];

// Labels follow the request; bins are left-inclusive/right-exclusive,
// so ">2" is gain >= 2% and "<0.1" also catches any negative gain.
const GAIN_BINS: BinDef[] = [
  { label: "<0.1", min: -Infinity, max: 0.1 },
  { label: "0.1-0.2", min: 0.1, max: 0.2 },
  { label: "0.2-0.3", min: 0.2, max: 0.3 },
  { label: "0.3-0.5", min: 0.3, max: 0.5 },
  { label: "0.5-1", min: 0.5, max: 1 },
  { label: "1-2", min: 1, max: 2 },
  { label: ">2", min: 2, max: Infinity },
];

// Exit-close gain bins: left-inclusive/right-exclusive, so exactly
// 0 falls in "0~0.1" and the last bin ">1" is gain >= 1%.
const EXIT_GAIN_BINS: BinDef[] = [
  { label: "<-0.5", min: -Infinity, max: -0.5 },
  { label: "-0.5~-0.3", min: -0.5, max: -0.3 },
  { label: "-0.3~-0.2", min: -0.3, max: -0.2 },
  { label: "-0.2~-0.1", min: -0.2, max: -0.1 },
  { label: "-0.1~0", min: -0.1, max: 0 },
  { label: "0~0.1", min: 0, max: 0.1 },
  { label: "0.1~0.2", min: 0.1, max: 0.2 },
  { label: "0.2~0.3", min: 0.2, max: 0.3 },
  { label: "0.3~0.5", min: 0.3, max: 0.5 },
  { label: "0.5~1", min: 0.5, max: 1 },
  { label: ">1", min: 1, max: Infinity },
];

const DURATION_GAIN_BINS: BinDef[] = [
  { label: "1", min: 1, max: 2 },
  { label: "2-3", min: 2, max: 4 },
  { label: "4-5", min: 4, max: 6 },
  { label: "6-10", min: 6, max: 11 },
  { label: "11-20", min: 11, max: 21 },
  { label: ">20", min: 21, max: Infinity },
];

function thresholdShare(values: number[], threshold: number): ThresholdShare {
  const count = values.filter((v) => v >= threshold).length;
  const share = values.length > 0 ? count / values.length : 0;
  return { count, share, sharePct: share * 100 };
}

/** Count/share of values satisfying a predicate (sign shares). */
function predicateShare(
  values: number[],
  predicate: (v: number) => boolean,
): ThresholdShare {
  const count = values.filter(predicate).length;
  const share = values.length > 0 ? count / values.length : 0;
  return { count, share, sharePct: share * 100 };
}

/**
 * Delayed-entry (hold-confirmation) statistics for delays 0..5 over
 * the main scan's completed events. Retention (bars i..i+d in the
 * same session, none with close<MAXMA) is exactly durationBars > d,
 * because bars i..endIndex-1 are the in-session non-break bars.
 */
function delayedEntryStats(
  bars: CrossUpBar[],
  main: EventScan,
): CrossUpStats["delayedEntry"] {
  const originalSignals = main.signals;
  const delays: DelayedEntryDelayStats[] = [];
  for (let d = 0; d <= 5; d++) {
    const gains: number[] = [];
    const ceilings: number[] = [];
    let entryAtSessionEndCount = 0;
    let trueExitCount = 0;
    let forcedExitCount = 0;
    for (const event of main.completed) {
      if (event.durationBars <= d) continue;
      const entryIndex = event.signalIndex + d;
      const entryClose = bars[entryIndex]?.c;
      if (entryClose === undefined) continue;
      gains.push((event.exitClose / entryClose - 1) * 100);
      // Ceiling range: bars after the entry bar up to endIndex-1
      // (the bar before a true break, or the session's last bar
      // when forced). Empty range (entry is that last bar) -> 0.
      ceilings.push(
        entryIndex + 1 <= event.endIndex - 1
          ? (main.rangeMaxHigh(entryIndex + 1, event.endIndex - 1) / entryClose - 1) * 100
          : 0,
      );
      if (event.endKind === "trueBreakdown") {
        trueExitCount++;
      } else {
        forcedExitCount++;
        if (entryIndex === event.endIndex - 1) entryAtSessionEndCount++;
      }
    }
    const gainsSorted = sortedCopy(gains);
    const sumPctPoints = gains.reduce((a, b) => a + b, 0);
    const retainedShare = originalSignals > 0 ? gains.length / originalSignals : 0;
    delays.push({
      delayBars: d,
      retainedCount: gains.length,
      retainedShare,
      retainedSharePct: retainedShare * 100,
      entryAtSessionEndCount,
      trueExitCount,
      forcedExitCount,
      exitGainPct: {
        mean: mean(gains),
        median: percentileType7(gainsSorted, 0.5),
        p25: percentileType7(gainsSorted, 0.25),
        p75: percentileType7(gainsSorted, 0.75),
        min: gainsSorted[0] ?? null,
        max: gainsSorted[gainsSorted.length - 1] ?? null,
        sumPctPoints,
        positive: predicateShare(gains, (v) => v > 0),
        zero: predicateShare(gains, (v) => v === 0),
        atLeast0_5Pct: predicateShare(gains, (v) => v >= 0.5),
        atMostMinus0_5Pct: predicateShare(gains, (v) => v <= -0.5),
      },
      contributionPerOriginalSignalPctPoints:
        originalSignals > 0 ? sumPctPoints / originalSignals : 0,
      ceilingGainPct: {
        mean: mean(ceilings),
        median: percentileType7(sortedCopy(ceilings), 0.5),
      },
    });
  }
  return { originalSignals, delays };
}

const TRAILING_DISTANCES_PCT = [0.05, 0.1, 0.15, 0.2, 0.3, 0.5];
const TRAILING_COST_PCT = 0.03;

interface TrailingOutcome {
  gainPct: number;
  holdingBars: number;
  reason: TrailingExitReason;
}

/**
 * One trailing-stop episode: entered at the signal bar's close,
 * peak starting at the entry price (signal bar's high excluded),
 * stop = peak * (1 - distance). Conservative caliber tests each
 * later in-session bar's low against the stop from the peak
 * through the previous bar before that bar's high may raise the
 * peak; optimistic caliber raises the peak with the bar's high
 * first. Variant B additionally exits at the first close below
 * MAXMA (tested after the same bar's trailing trigger). Untriggered
 * episodes exit forced at the session's last close.
 */
function simulateTrailingExit(
  bars: CrossUpBar[],
  maxMa: (number | null)[],
  event: CompletedEvent,
  distanceFraction: number,
  variant: "A" | "B",
  optimistic: boolean,
): TrailingOutcome {
  const i = event.signalIndex;
  const entry = bars[i]?.c ?? 0;
  const lastIndex = event.sessionEndIndex - 1;
  let peak = entry;
  for (let k = i + 1; k <= lastIndex; k++) {
    const bar = bars[k];
    if (!bar) break;
    const oldStop = peak * (1 - distanceFraction);
    if (optimistic) {
      peak = Math.max(peak, bar.h);
      const stop = peak * (1 - distanceFraction);
      if (bar.l <= stop) {
        // Gap through the previous peak's stop exits at the open;
        // otherwise the price fell from this bar's high through
        // the new stop, so exit at the stop itself.
        const exit = bar.o <= oldStop ? bar.o : stop;
        return {
          gainPct: (exit / entry - 1) * 100,
          holdingBars: k - i,
          reason: "trailingStop",
        };
      }
    } else {
      if (bar.l <= oldStop) {
        const exit = Math.min(oldStop, bar.o);
        return {
          gainPct: (exit / entry - 1) * 100,
          holdingBars: k - i,
          reason: "trailingStop",
        };
      }
      peak = Math.max(peak, bar.h);
    }
    if (variant === "B") {
      const m = maxMa[k];
      if (m !== null && m !== undefined && bar.c < m) {
        return {
          gainPct: (bar.c / entry - 1) * 100,
          holdingBars: k - i,
          reason: "maxmaBreak",
        };
      }
    }
  }
  const exit = bars[lastIndex]?.c ?? entry;
  return {
    gainPct: (exit / entry - 1) * 100,
    holdingBars: lastIndex - i,
    reason: "sessionForced",
  };
}

function reasonShare(count: number, total: number): ThresholdShare {
  const share = total > 0 ? count / total : 0;
  return { count, share, sharePct: share * 100 };
}

function exitReasonShares(
  outcomes: TrailingOutcome[],
  variant: "A" | "B",
): TrailingExitDistanceStats["exitReasons"] {
  const total = outcomes.length;
  const countOf = (reason: TrailingExitReason) =>
    outcomes.filter((o) => o.reason === reason).length;
  return {
    trailingStop: reasonShare(countOf("trailingStop"), total),
    maxmaBreak:
      variant === "B" ? reasonShare(countOf("maxmaBreak"), total) : null,
    sessionForced: reasonShare(countOf("sessionForced"), total),
  };
}

/**
 * Trailing-stop exit statistics: variants A/B x six distances over
 * every signal as an independent episode, conservative caliber,
 * plus the optimistic same-bar sensitivity for all distances.
 */
function trailingExitStats(
  bars: CrossUpBar[],
  maxMa: (number | null)[],
  main: EventScan,
): CrossUpStats["trailingExit"] {
  const variantDefs: { variant: "A" | "B"; label: string }[] = [
    { variant: "A", label: "純移動停利" },
    { variant: "B", label: "移動停利+MAXMA跌破先到先出" },
  ];
  const outcomesFor = (
    variant: "A" | "B",
    distancePct: number,
    optimistic: boolean,
  ): TrailingOutcome[] =>
    main.completed.map((event) =>
      simulateTrailingExit(
        bars,
        maxMa,
        event,
        distancePct / 100,
        variant,
        optimistic,
      ),
    );
  return {
    signals: main.signals,
    costPct: TRAILING_COST_PCT,
    distancesPct: [...TRAILING_DISTANCES_PCT],
    variants: variantDefs.map(({ variant, label }) => ({
      variant,
      label,
      distances: TRAILING_DISTANCES_PCT.map((distancePct) => {
        const outcomes = outcomesFor(variant, distancePct, false);
        const gains = outcomes.map((o) => o.gainPct);
        const gainsSorted = sortedCopy(gains);
        const gainMean = mean(gains);
        return {
          distancePct,
          count: outcomes.length,
          gainPct: {
            mean: gainMean,
            median: percentileType7(gainsSorted, 0.5),
            p10: percentileType7(gainsSorted, 0.1),
            p90: percentileType7(gainsSorted, 0.9),
            min: gainsSorted[0] ?? null,
            max: gainsSorted[gainsSorted.length - 1] ?? null,
            positive: predicateShare(gains, (v) => v > 0),
            atLeast0_5Pct: predicateShare(gains, (v) => v >= 0.5),
            netMeanAfterCostPct:
              gainMean === null ? null : gainMean - TRAILING_COST_PCT,
          },
          meanHoldingBars: mean(outcomes.map((o) => o.holdingBars)),
          exitReasons: exitReasonShares(outcomes, variant),
          bins: binShares(gains, EXIT_GAIN_BINS),
        };
      }),
    })),
    optimisticSensitivity: {
      exitPriceLogic:
        "樂觀口徑：同根先用本根 high 更新 peak，再用新停利價 peak*(1-d) 檢查本根 low 是否觸發；觸發出場價為新停利價，但若本根 open 已跌破前一 peak 的停利價（跳空跌破舊停利價）則用 open 出場。變體 B 同根仍先判移動停利、未觸發才判收盤跌破 MAXMA；session 強制出場與持有根數口徑與保守口徑相同。",
      variants: variantDefs.map(({ variant, label }) => ({
        variant,
        label,
        distances: TRAILING_DISTANCES_PCT.map((distancePct) => {
          const outcomes = outcomesFor(variant, distancePct, true);
          const gains = outcomes.map((o) => o.gainPct);
          return {
            distancePct,
            count: outcomes.length,
            gainPct: {
              mean: mean(gains),
              median: percentileType7(sortedCopy(gains), 0.5),
              positive: predicateShare(gains, (v) => v > 0),
            },
            meanHoldingBars: mean(outcomes.map((o) => o.holdingBars)),
            exitReasons: exitReasonShares(outcomes, variant),
          };
        }),
      })),
    },
  };
}

/** Exact per-bar duration distribution, durationBars = 1..max. */
function durationExactStats(
  durations: number[],
): CrossUpStats["durationExact"] {
  const total = durations.length;
  const maxDurationBars =
    total > 0 ? durations.reduce((a, b) => Math.max(a, b), 0) : null;
  const rows: DurationExactRow[] = [];
  if (maxDurationBars !== null) {
    const counts = new Array<number>(maxDurationBars + 1).fill(0);
    for (const d of durations) counts[d] = (counts[d] ?? 0) + 1;
    let cumulative = 0;
    for (let d = 1; d <= maxDurationBars; d++) {
      const count = counts[d] ?? 0;
      cumulative += count;
      const share = total > 0 ? count / total : 0;
      const cumulativeShare = total > 0 ? cumulative / total : 0;
      rows.push({
        durationBars: d,
        count,
        share,
        sharePct: share * 100,
        cumulativeCount: cumulative,
        cumulativeShare,
        cumulativeSharePct: cumulativeShare * 100,
      });
    }
  }
  return { total, maxDurationBars, rows };
}

/** Pearson correlation, null when undefined (<2 points or no variance). */
export function pearson(xs: number[], ys: number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return null;
  const mx = mean(xs.slice(0, n)) ?? 0;
  const my = mean(ys.slice(0, n)) ?? 0;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = (xs[i] ?? 0) - mx;
    const dy = (ys[i] ?? 0) - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  if (sxx === 0 || syy === 0) return null;
  return sxy / Math.sqrt(sxx * syy);
}

/** Average ranks (ties share the mean rank), 1-based. */
function averageRanks(values: number[]): number[] {
  const order = values
    .map((v, i) => ({ v, i }))
    .sort((a, b) => a.v - b.v);
  const ranks = new Array<number>(values.length).fill(0);
  let start = 0;
  while (start < order.length) {
    let end = start;
    while (
      end + 1 < order.length &&
      (order[end + 1]?.v ?? NaN) === (order[start]?.v ?? NaN)
    ) {
      end++;
    }
    const rank = (start + end) / 2 + 1;
    for (let k = start; k <= end; k++) {
      const entry = order[k];
      if (entry) ranks[entry.i] = rank;
    }
    start = end + 1;
  }
  return ranks;
}

/** Spearman rank correlation (Pearson over average ranks). */
export function spearman(xs: number[], ys: number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return null;
  return pearson(averageRanks(xs.slice(0, n)), averageRanks(ys.slice(0, n)));
}

function sizeStats(counts: number[]): SessionSizeStats {
  const sorted = sortedCopy(counts);
  return {
    min: sorted[0] ?? null,
    median: percentileType7(sorted, 0.5),
    max: sorted[sorted.length - 1] ?? null,
  };
}

function toExtreme(bars: CrossUpBar[], event: CompletedEvent): ExtremeEvent {
  const signalBar = bars[event.signalIndex];
  const endBar = bars[event.endIndex];
  const rangeEndBar = bars[event.endIndex - 1];
  return {
    signalIndex: event.signalIndex,
    signalTime: signalBar
      ? barTime(signalBar)
      : { epochSec: 0, taipei: formatTaipei(0) },
    signalClose: signalBar?.c ?? 0,
    endKind: event.endKind,
    endTime: endBar ? barTime(endBar) : null,
    rangeEndTime: rangeEndBar
      ? barTime(rangeEndBar)
      : { epochSec: 0, taipei: formatTaipei(0) },
    durationBars: event.durationBars,
    rangeHigh: event.rangeHigh,
    gainPct: event.gainPct,
  };
}

function specificEvent(
  bars: CrossUpBar[],
  maxMa: (number | null)[],
  sessionIds: Int32Array,
  main: EventScan,
): SpecificEvent {
  const base: SpecificEvent = {
    requestedTime: SPECIFIC_EVENT_LABEL,
    occurrences: 0,
    found: false,
    isSignal: false,
    reason: null,
    signalClose: null,
    durationBars: null,
    gainPct: null,
    exitCloseGainPct: null,
    rangeHigh: null,
    endKind: null,
    endTime: null,
    rangeEndTime: null,
  };
  let index = -1;
  for (let i = 0; i < bars.length; i++) {
    if (bars[i]?.ts === SPECIFIC_EVENT_TS) {
      base.occurrences++;
      if (index < 0) index = i;
    }
  }
  if (index < 0) {
    base.reason = "資料中沒有這個時間的 5 分 K";
    return base;
  }
  base.found = true;
  const bar = bars[index];
  base.signalClose = bar?.c ?? null;
  const event = main.bySignalIndex.get(index);
  if (event) {
    base.isSignal = true;
    base.durationBars = event.durationBars;
    base.gainPct = event.gainPct;
    base.exitCloseGainPct = event.exitCloseGainPct;
    base.rangeHigh = event.rangeHigh;
    base.endKind = event.endKind;
    const endBar = bars[event.endIndex];
    base.endTime = endBar ? barTime(endBar) : null;
    const rangeEndBar = bars[event.endIndex - 1];
    base.rangeEndTime = rangeEndBar ? barTime(rangeEndBar) : null;
    return base;
  }
  const m = maxMa[index];
  const mPrev = index > 0 ? maxMa[index - 1] : null;
  const prev = index > 0 ? bars[index - 1] : undefined;
  if (!bar || m === null || m === undefined || mPrev === null || mPrev === undefined || !prev) {
    base.reason = "MAXMA 暖身未完成（前 20 根內）";
  } else if (!(bar.c > m)) {
    base.reason = "收盤未嚴格大於當根 MAXMA";
  } else if (!(prev.c < mPrev)) {
    base.reason = "前一根收盤未嚴格小於前一根 MAXMA";
  } else if (sessionIds[index] !== sessionIds[index - 1]) {
    base.reason = "符合價格條件但前一根在上一 session，依跨盤規則排除（計入 excludedCrossSessionSignals）";
  } else {
    base.reason = "不符合訊號定義";
  }
  return base;
}

const SESSION_CLASSIFICATION_5M =
  "依 bar 起始時間（Asia/Taipei）判定：日盤 08:45-13:40 為 D+當日日期；夜盤晚間 15:00-23:55 為 N+當日日期、凌晨 00:00-04:55 為 N+前一日日期（跨午夜同一夜盤）；相鄰 bar 的 session key 不同即邊界。落在上述時段外的 bar 歸為異常、自成一個 session（前後皆邊界）。另：颱風等休市日會讓同一夜盤以相同時間戳重複存入次一交易日（序列中時間倒退、session key 相同），此類重複複本各自視為獨立 session 實例，計入 duplicateSessionCopies，避免訊號在同一夜盤的重播複本內跌破。";

const SESSION_CLASSIFICATION_60M =
  "依 bar 起始時間（Asia/Taipei）判定，與 5 分 K 相同窗口：日盤 08:45-13:40 為 D+當日日期（完整日盤為 08:45、09:45、10:45、11:45、12:45 共 5 根）；夜盤晚間 15:00-23:55 為 N+當日日期、凌晨 00:00-04:55 為 N+前一日日期（跨午夜同一夜盤；完整夜盤為 15:00 起每小時一根至次日 04:00 共 14 根，2017-05-15 前無夜盤）；相鄰 bar 的 session key 不同即邊界。落在上述時段外的 bar 歸為異常、自成一個 session（前後皆邊界）。另：颱風等休市日會讓同一夜盤以相同時間戳重複存入次一交易日（序列中時間倒退、session key 相同），此類重複複本各自視為獨立 session 實例，計入 duplicateSessionCopies，避免訊號在同一夜盤的重播複本內跌破。";

function buildSessionValidation(
  assignment: SessionAssignment,
  classification: string,
): SessionValidation {
  const daySessions = assignment.sessions.filter((s) => s.kind === "day");
  const nightSessions = assignment.sessions.filter((s) => s.kind === "night");
  const anomalySessions = assignment.sessions.filter((s) => s.kind === "anomaly");
  return {
    sessionCount: assignment.sessions.length,
    daySessionCount: daySessions.length,
    nightSessionCount: nightSessions.length,
    anomalySessionCount: anomalySessions.length,
    barsPerSession: sizeStats(assignment.sessions.map((s) => s.barCount)),
    dayBarsPerSession: sizeStats(daySessions.map((s) => s.barCount)),
    nightBarsPerSession: sizeStats(nightSessions.map((s) => s.barCount)),
    anomalyBarCount: assignment.anomalyBarCount,
    anomalyTimeRange:
      assignment.anomalyFirstTs !== null && assignment.anomalyLastTs !== null
        ? {
            first: {
              epochSec: assignment.anomalyFirstTs / 1000,
              taipei: formatTaipei(assignment.anomalyFirstTs),
            },
            last: {
              epochSec: assignment.anomalyLastTs / 1000,
              taipei: formatTaipei(assignment.anomalyLastTs),
            },
          }
        : null,
    duplicateSessionCopies: assignment.duplicateCopies,
    classification,
  };
}

/** Aggregate one filter60m group over the main scan's events. */
function filter60mGroupStats(
  events: CompletedEvent[],
  originalSignals: number,
): Filter60mGroupStats {
  const durations = events.map((e) => e.durationBars);
  const durationsSorted = sortedCopy(durations);
  const rangeGains = events.map((e) => e.gainPct);
  const rangeGainsSorted = sortedCopy(rangeGains);
  const exitGains = events.map((e) => e.exitCloseGainPct);
  const exitGainsSorted = sortedCopy(exitGains);
  const trueCount = events.filter((e) => e.endKind === "trueBreakdown").length;
  const forcedCount = events.length - trueCount;
  const distribution: Filter60mDurationRow[] = [];
  let cumulative = 0;
  for (let d = 1; d <= 11; d++) {
    const count =
      d <= 10
        ? durations.filter((v) => v === d).length
        : durations.filter((v) => v >= 11).length;
    cumulative += count;
    const share = events.length > 0 ? count / events.length : 0;
    const cumulativeShare = events.length > 0 ? cumulative / events.length : 0;
    distribution.push({
      label: d <= 10 ? String(d) : "11+",
      durationBars: d <= 10 ? d : null,
      count,
      share,
      sharePct: share * 100,
      cumulativeCount: cumulative,
      cumulativeShare,
      cumulativeSharePct: cumulativeShare * 100,
    });
  }
  return {
    count: events.length,
    shareOfOriginalSignals: reasonShare(events.length, originalSignals),
    trueBreakdowns: trueCount,
    trueBreakdownShare: reasonShare(trueCount, events.length),
    forcedBreakdowns: forcedCount,
    forcedBreakdownShare: reasonShare(forcedCount, events.length),
    durationBars: {
      mean: mean(durations),
      median: percentileType7(durationsSorted, 0.5),
      p25: percentileType7(durationsSorted, 0.25),
      p75: percentileType7(durationsSorted, 0.75),
      p90: percentileType7(durationsSorted, 0.9),
      max: durationsSorted[durationsSorted.length - 1] ?? null,
      distribution,
    },
    rangeGainPct: {
      mean: mean(rangeGains),
      median: percentileType7(rangeGainsSorted, 0.5),
      p75: percentileType7(rangeGainsSorted, 0.75),
      p90: percentileType7(rangeGainsSorted, 0.9),
      atLeast0_5Pct: thresholdShare(rangeGains, 0.5),
      atLeast1Pct: thresholdShare(rangeGains, 1),
    },
    exitCloseGainPct: {
      mean: mean(exitGains),
      median: percentileType7(exitGainsSorted, 0.5),
      p25: percentileType7(exitGainsSorted, 0.25),
      p75: percentileType7(exitGainsSorted, 0.75),
      p90: percentileType7(exitGainsSorted, 0.9),
      positive: predicateShare(exitGains, (v) => v > 0),
      atLeast0_5Pct: thresholdShare(exitGains, 0.5),
    },
  };
}

const PREV60M_DISTANCE_BINS: { key: string; label: string; definition: string }[] = [
  { key: "rLtMinus1Pct", label: "r < -1%", definition: "r < -1%" },
  {
    key: "rMinus1ToMinus05Pct",
    label: "-1% ≤ r < -0.5%",
    definition: "-1% ≤ r < -0.5%",
  },
  {
    key: "rMinus05ToMinus02Pct",
    label: "-0.5% ≤ r < -0.2%",
    definition: "-0.5% ≤ r < -0.2%",
  },
  {
    key: "rMinus02ToZeroPct",
    label: "-0.2% ≤ r ≤ 0",
    definition: "-0.2% ≤ r ≤ 0",
  },
  {
    key: "rZeroToPlus02Pct",
    label: "0 < r ≤ +0.2%",
    definition: "0 < r ≤ +0.2%",
  },
  { key: "rGtPlus02Pct", label: "r > +0.2%", definition: "r > +0.2%" },
];

const PREV60M_STRATA_NOTES =
  "prev60mStrata 與 filter60m 使用完全相同的 5 分 K 訊號、session 強制跌破事件與前一根 60K 對齊：前一根為訊號所屬 60K 區間的前一根已完成 60K，不用正在形成的所屬區間那根；訊號在每盤第一個 60K 區間時用上一盤最後一根 60K（資料帶 bucket key s 時以 s 對齊、無 s 時以時間戳對齊，休市重複夜盤複本各自獨立）。前一根 60K 不存在或其 MINMA60/MAXMA60 暖身不足 20 根者計 warmupExcluded，不進三區與六箱；classified+warmupExcluded=totalSignals。MAXMA60=max(MA5,MA10,MA20)、MINMA60=min(MA5,MA10,MA20)，MA 用 60K 收盤價、含前一根自身收盤、全期連續不重置。三區分層：belowMin 為前一根收盤<MINMA60、inBand 為 MINMA60≤收盤≤MAXMA60（恰等於任一邊界歸帶內）、aboveMax 為收盤>MAXMA60。距離 r=前一根收盤/MAXMA60-1，六箱依序為 r<-1%、-1%≤r<-0.5%、-0.5%≤r<-0.2%、-0.2%≤r≤0、0<r≤+0.2%、r>+0.2%（r>0 的兩箱加總等於 aboveMax）。經歷根數、區間最高漲幅（訊號 K 到跌破前一根最高價/訊號收盤-1）、跌破收盤漲幅（跌破 K 收盤/訊號收盤-1，強制跌破用該盤最後一根收盤）定義與 durationExact/exitCloseGainPct/filter60m 完全一致；中位數為 type7。百分比欄位單位為 %（例如 0.091 表示 0.091%）：shareOfClassifiedPct 分母為 classified、shareOfTotalPct 分母為 totalSignals，oneBarPct/maxGainGe05Pct/exitClosePositivePct/exitCloseGe05Pct 分母為該層 count；netMeanPct=exitCloseGainMeanPct-0.03（扣 0.03% 成本）。overallClassified 為已分類訊號整體的未分層對照（不含暖身排除者）；未分層全體基準（全部訊號）平均跌破收盤漲幅約 -0.001%、區間最高漲幅平均約 0.091%，overallClassified 因排除暖身者可與全體基準有極小差異。";

/** Aggregate one prev60mStrata group over the main scan's events. */
function prev60mStratumStats(
  events: CompletedEvent[],
  classified: number,
  totalSignals: number,
): Prev60mStratumStats {
  const count = events.length;
  const durations = events.map((e) => e.durationBars);
  const maxGains = events.map((e) => e.gainPct);
  const exitGains = events.map((e) => e.exitCloseGainPct);
  const pctOfGroup = (values: number[], predicate: (v: number) => boolean) =>
    count > 0 ? (values.filter(predicate).length / count) * 100 : 0;
  const exitCloseGainMeanPct = mean(exitGains);
  return {
    count,
    shareOfClassifiedPct: classified > 0 ? (count / classified) * 100 : 0,
    shareOfTotalPct: totalSignals > 0 ? (count / totalSignals) * 100 : 0,
    durationMean: mean(durations),
    durationMedian: percentileType7(sortedCopy(durations), 0.5),
    oneBarPct: pctOfGroup(durations, (v) => v === 1),
    maxGainMeanPct: mean(maxGains),
    maxGainMedianPct: percentileType7(sortedCopy(maxGains), 0.5),
    maxGainGe05Pct: pctOfGroup(maxGains, (v) => v >= 0.5),
    exitCloseGainMeanPct,
    exitCloseGainMedianPct: percentileType7(sortedCopy(exitGains), 0.5),
    exitClosePositivePct: pctOfGroup(exitGains, (v) => v > 0),
    exitCloseGe05Pct: pctOfGroup(exitGains, (v) => v >= 0.5),
    netMeanPct:
      exitCloseGainMeanPct === null ? null : exitCloseGainMeanPct - 0.03,
  };
}

const FILTER60M_MINMA_NOTES =
  "filter60mMinma 與 filter60m 的對齊、暖身與事件口徑完全相同，唯一差別是過濾條件改為前一根已完成 60K 收盤>MINMA60（嚴格；MINMA60=min(MA5,MA10,MA20)，MA 用 60K 收盤、含當根收盤、全期連續不重置）。「前一根」為訊號 5 分 K 所屬 60K 區間的前一根已完成 60K，盤首區間用上一盤最後一根；前一根不存在或 MINMA60/MAXMA60 暖身不足 20 根計 warmupExcludedCount，視為不過（計入 notRetainedCount，不計入 filteredOut 條件不成立組）；retained+filteredOut+warmupExcludedCount=originalSignals。各組指標口徑與 filter60m 相同：真/強制跌破計數占比（分母該組 count）、經歷根數平均/中位數/P25/P75/P90/最大與逐根分布（1-10 根逐根、11+ 合併，含累計占比）、區間最高漲幅平均/中位數/P75/P90/≥0.5%/≥1% 比例、跌破收盤漲幅平均/中位數/P25/P75/P90/正值/≥0.5% 比例，百分位 type7；exitCloseGainPct.netMeanPct 為跌破收盤平均扣 0.03% 成本後淨平均。";

const FILTER60M_BANDS_NOTES =
  "filter60mBands 依前一根已完成 60K 收盤相對其 MINMA60/MAXMA60 的位置分三組：aboveMax 為收盤>MAXMA60、betweenMinMax 為 MINMA60<收盤≤MAXMA60、belowOrEqualMin 為收盤≤MINMA60（恰等於 MINMA60 歸此組，與 prev60mStrata.inBand 含下邊界的定義不同）。對齊與暖身同 filter60m：盤首區間用上一盤最後一根 60K，暖身不足另計 warmupExcludedCount、不併入任一組，classified+warmupExcludedCount=totalSignals。每組指標口徑與 prev60mStrata 相同（經歷根數、區間最高漲幅、跌破收盤漲幅定義一致，百分比欄位單位 %，shareOfClassifiedPct 分母 classified、shareOfTotalPct 分母 totalSignals，netMeanPct 扣 0.03% 成本）。勾稽：aboveMax 與 filter60m 保留組一致，aboveMax+betweenMinMax 與 filter60mMinma 保留組一致，belowOrEqualMin 與 filter60mMinma 條件不成立組一致。";

/** filter60m group statistics plus the net-of-cost exit mean. */
function filter60mMinmaGroupStats(
  events: CompletedEvent[],
  originalSignals: number,
): Filter60mMinmaGroupStats {
  const group = filter60mGroupStats(events, originalSignals);
  const exitMean = group.exitCloseGainPct.mean;
  return {
    ...group,
    exitCloseGainPct: {
      ...group.exitCloseGainPct,
      netMeanPct: exitMean === null ? null : exitMean - 0.03,
    },
  };
}

/**
 * Previous-60m entry filter and strata over the main 5m scan (see
 * the module header for the caliber). The containing 60m interval
 * is found by the stored bucket key s when every bar carries one
 * (exact, duplicate copies distinct), else by timestamp. The
 * previous 60m bar is the sequence predecessor of the containing
 * bar (or the last 60m bar before the containing bucket when that
 * bar is missing), so a signal in a session's first 60m interval
 * uses the previous session's last 60m bar. Both results share
 * this single alignment/warm-up pass, so their counts reconcile
 * by construction.
 */
function previous60mStats(
  bars: CrossUpBar[],
  bars60m: CrossUpBar[],
  main: EventScan,
): {
  filter60m: Filter60mStats;
  prev60mStrata: Prev60mStrataStats;
  filter60mMinma: Filter60mMinmaStats;
  filter60mBands: Filter60mBandsStats;
} {
  const maxMa60 = maxMaSeries(bars60m.map((b) => b.c));
  const minMa60 = minMaSeries(bars60m.map((b) => b.c));
  const sessionIds60 = assignSessions(bars60m, false).ids;
  const useS =
    bars60m.length > 0 &&
    bars.every((b) => typeof b.s === "number") &&
    bars60m.every((b) => typeof b.s === "number");
  const indexByS60 = new Map<number, number>();
  if (useS) {
    bars60m.forEach((b, i) => {
      if (typeof b.s === "number" && !indexByS60.has(b.s)) indexByS60.set(b.s, i);
    });
  }
  // Last index whose key (s in s mode, ts in ts mode) is < limit
  // (strict) or <= limit; -1 when none. Both sequences are in
  // ascending key order in their respective modes.
  const lastIndexBefore = (limit: number, strict: boolean): number => {
    let lo = 0;
    let hi = bars60m.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const bar = bars60m[mid];
      const key = useS ? (bar?.s ?? NaN) : (bar?.ts ?? NaN);
      if (strict ? key < limit : key <= limit) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found;
  };

  const retained: CompletedEvent[] = [];
  const filteredOut: CompletedEvent[] = [];
  const sameSession: CompletedEvent[] = [];
  const twoConsecutive: CompletedEvent[] = [];
  const classifiedEvents: CompletedEvent[] = [];
  const zoneEvents: Record<Prev60mZone, CompletedEvent[]> = {
    belowMin: [],
    inBand: [],
    aboveMax: [],
  };
  const distanceBinEvents: CompletedEvent[][] = PREV60M_DISTANCE_BINS.map(
    () => [],
  );
  const retainedMinma: CompletedEvent[] = [];
  const filteredOutMinma: CompletedEvent[] = [];
  const bandEvents: Record<Filter60mBand, CompletedEvent[]> = {
    aboveMax: [],
    betweenMinMax: [],
    belowOrEqualMin: [],
  };
  let warmupExcludedCount = 0;
  const alignment: Filter60mStats["alignment"] = {
    mode: useS ? "s" : "ts",
    signalsChecked: main.completed.length,
    containing60mFoundCount: 0,
    containing60mMissingCount: 0,
    containingIntervalContainsSignalCount: 0,
    containingIntervalMismatchCount: 0,
    previous60mFoundCount: 0,
    noPrevious60mCount: 0,
    previousIntervalEndsAtOrBeforeSignalStartCount: 0,
    previousIntervalNotBeforeSignalCount: 0,
    previousIsImmediatePrecedingBucketCount: 0,
    previousIsEarlierBucketCount: 0,
    previousSameSessionCount: 0,
    previousCrossSessionCount: 0,
  };

  for (const event of main.completed) {
    const signalBar = bars[event.signalIndex];
    if (!signalBar) continue;
    let containingIndex = -1;
    let previousIndex = -1;
    let immediateBucket = false;
    if (useS && typeof signalBar.s === "number") {
      const bucketS = Math.floor(signalBar.s / 60) * 60;
      containingIndex = indexByS60.get(bucketS) ?? -1;
      previousIndex =
        containingIndex >= 0
          ? containingIndex - 1
          : lastIndexBefore(bucketS, true);
      const prevS =
        previousIndex >= 0 ? bars60m[previousIndex]?.s : undefined;
      immediateBucket = prevS === bucketS - 60;
    } else {
      const lastAtOrBefore = lastIndexBefore(signalBar.ts, false);
      const candidate =
        lastAtOrBefore >= 0 ? bars60m[lastAtOrBefore] : undefined;
      if (candidate && signalBar.ts < candidate.ts + 3600000) {
        containingIndex = lastAtOrBefore;
        previousIndex = containingIndex - 1;
      } else {
        // Containing bucket missing: the last 60m bar starting at
        // or before the signal is the previous present bar.
        previousIndex = lastAtOrBefore;
      }
      const prevBar =
        previousIndex >= 0 ? bars60m[previousIndex] : undefined;
      immediateBucket =
        prevBar !== undefined &&
        prevBar.ts + 3600000 <= signalBar.ts &&
        prevBar.ts + 3600000 > signalBar.ts - 3600000;
    }

    const containingBar =
      containingIndex >= 0 ? bars60m[containingIndex] : undefined;
    if (containingBar) {
      alignment.containing60mFoundCount++;
      if (
        containingBar.ts <= signalBar.ts &&
        signalBar.ts < containingBar.ts + 3600000
      ) {
        alignment.containingIntervalContainsSignalCount++;
      } else {
        alignment.containingIntervalMismatchCount++;
      }
    } else {
      alignment.containing60mMissingCount++;
    }

    const previousBar =
      previousIndex >= 0 ? bars60m[previousIndex] : undefined;
    let previousSameSession: boolean | null = null;
    if (previousBar) {
      alignment.previous60mFoundCount++;
      if (previousBar.ts + 3600000 <= signalBar.ts) {
        alignment.previousIntervalEndsAtOrBeforeSignalStartCount++;
      } else {
        alignment.previousIntervalNotBeforeSignalCount++;
      }
      if (immediateBucket) {
        alignment.previousIsImmediatePrecedingBucketCount++;
      } else {
        alignment.previousIsEarlierBucketCount++;
      }
      previousSameSession =
        containingIndex >= 0
          ? sessionIds60[previousIndex] === sessionIds60[containingIndex]
          : sessionKeyOf(previousBar.ts).key ===
            sessionKeyOf(signalBar.ts).key;
      if (previousSameSession) alignment.previousSameSessionCount++;
      else alignment.previousCrossSessionCount++;
    } else {
      alignment.noPrevious60mCount++;
    }

    const prevMaxMa =
      previousIndex >= 0 ? maxMa60[previousIndex] : null;
    const prevMinMa =
      previousIndex >= 0 ? minMa60[previousIndex] : null;
    if (
      !previousBar ||
      prevMaxMa === null ||
      prevMaxMa === undefined ||
      prevMinMa === null ||
      prevMinMa === undefined
    ) {
      warmupExcludedCount++;
      continue;
    }
    classifiedEvents.push(event);
    zoneEvents[classifyPrev60mZone(previousBar.c, prevMinMa, prevMaxMa)].push(
      event,
    );
    distanceBinEvents[
      prev60mDistanceBinIndex(previousBar.c / prevMaxMa - 1)
    ]?.push(event);
    if (previousBar.c > prevMinMa) retainedMinma.push(event);
    else filteredOutMinma.push(event);
    bandEvents[classifyFilter60mBand(previousBar.c, prevMinMa, prevMaxMa)].push(
      event,
    );
    if (!(previousBar.c > prevMaxMa)) {
      filteredOut.push(event);
      continue;
    }
    retained.push(event);
    if (previousSameSession) sameSession.push(event);
    const prevPrevIndex = previousIndex - 1;
    const prevPrevBar =
      prevPrevIndex >= 0 ? bars60m[prevPrevIndex] : undefined;
    const prevPrevMaxMa =
      prevPrevIndex >= 0 ? maxMa60[prevPrevIndex] : null;
    if (
      prevPrevBar &&
      prevPrevMaxMa !== null &&
      prevPrevMaxMa !== undefined &&
      prevPrevBar.c > prevPrevMaxMa
    ) {
      twoConsecutive.push(event);
    }
  }

  const filter60m: Filter60mStats = {
    originalSignals: main.signals,
    retained: filter60mGroupStats(retained, main.signals),
    filteredOut: filter60mGroupStats(filteredOut, main.signals),
    warmupExcludedCount,
    warmupExcludedShare: reasonShare(warmupExcludedCount, main.signals),
    notRetainedCount: filteredOut.length + warmupExcludedCount,
    sameSession: filter60mGroupStats(sameSession, main.signals),
    twoConsecutive: filter60mGroupStats(twoConsecutive, main.signals),
    alignment,
  };

  const classified = classifiedEvents.length;
  const zoneTotal =
    zoneEvents.belowMin.length +
    zoneEvents.inBand.length +
    zoneEvents.aboveMax.length;
  const distanceBinTotal = distanceBinEvents.reduce(
    (sum, events) => sum + events.length,
    0,
  );
  const belowMinPlusInBandCount =
    zoneEvents.belowMin.length + zoneEvents.inBand.length;
  const positiveDistanceBinsCount =
    (distanceBinEvents[4]?.length ?? 0) + (distanceBinEvents[5]?.length ?? 0);
  const prev60mStrata: Prev60mStrataStats = {
    totalSignals: main.signals,
    warmupExcluded: warmupExcludedCount,
    classified,
    overallClassified: prev60mStratumStats(
      classifiedEvents,
      classified,
      main.signals,
    ),
    zones: {
      belowMin: prev60mStratumStats(
        zoneEvents.belowMin,
        classified,
        main.signals,
      ),
      inBand: prev60mStratumStats(zoneEvents.inBand, classified, main.signals),
      aboveMax: prev60mStratumStats(
        zoneEvents.aboveMax,
        classified,
        main.signals,
      ),
    },
    distanceBins: PREV60M_DISTANCE_BINS.map((bin, i) => ({
      ...bin,
      ...prev60mStratumStats(distanceBinEvents[i] ?? [], classified, main.signals),
    })),
    reconciliation: {
      zoneTotal,
      zoneTotalMatchesClassified: zoneTotal === classified,
      distanceBinTotal,
      distanceBinTotalMatchesClassified: distanceBinTotal === classified,
      aboveMaxCount: zoneEvents.aboveMax.length,
      filter60mRetainedCount: filter60m.retained.count,
      aboveMaxMatchesFilter60mRetained:
        zoneEvents.aboveMax.length === filter60m.retained.count,
      belowMinPlusInBandCount,
      filter60mFilteredOutCount: filter60m.filteredOut.count,
      belowMinPlusInBandMatchesFilter60mFilteredOut:
        belowMinPlusInBandCount === filter60m.filteredOut.count,
      positiveDistanceBinsCount,
      positiveDistanceBinsMatchAboveMax:
        positiveDistanceBinsCount === zoneEvents.aboveMax.length,
      classifiedPlusWarmupExcluded: classified + warmupExcludedCount,
      totalSignals: main.signals,
      classifiedPlusWarmupMatchesTotalSignals:
        classified + warmupExcludedCount === main.signals,
    },
    notes: PREV60M_STRATA_NOTES,
  };

  const filter60mMinma: Filter60mMinmaStats = {
    originalSignals: main.signals,
    retained: filter60mMinmaGroupStats(retainedMinma, main.signals),
    filteredOut: filter60mMinmaGroupStats(filteredOutMinma, main.signals),
    warmupExcludedCount,
    warmupExcludedShare: reasonShare(warmupExcludedCount, main.signals),
    notRetainedCount: filteredOutMinma.length + warmupExcludedCount,
    notes: FILTER60M_MINMA_NOTES,
  };

  const bandTotal =
    bandEvents.aboveMax.length +
    bandEvents.betweenMinMax.length +
    bandEvents.belowOrEqualMin.length;
  const aboveMaxPlusBetweenCount =
    bandEvents.aboveMax.length + bandEvents.betweenMinMax.length;
  const filter60mBands: Filter60mBandsStats = {
    totalSignals: main.signals,
    classified,
    warmupExcludedCount,
    aboveMax: prev60mStratumStats(bandEvents.aboveMax, classified, main.signals),
    betweenMinMax: prev60mStratumStats(
      bandEvents.betweenMinMax,
      classified,
      main.signals,
    ),
    belowOrEqualMin: prev60mStratumStats(
      bandEvents.belowOrEqualMin,
      classified,
      main.signals,
    ),
    reconciliation: {
      bandTotal,
      bandTotalMatchesClassified: bandTotal === classified,
      aboveMaxCount: bandEvents.aboveMax.length,
      filter60mRetainedCount: filter60m.retained.count,
      aboveMaxMatchesFilter60mRetained:
        bandEvents.aboveMax.length === filter60m.retained.count,
      aboveMaxPlusBetweenCount,
      filter60mMinmaRetainedCount: filter60mMinma.retained.count,
      aboveMaxPlusBetweenMatchesFilter60mMinmaRetained:
        aboveMaxPlusBetweenCount === filter60mMinma.retained.count,
      belowOrEqualMinCount: bandEvents.belowOrEqualMin.length,
      filter60mMinmaFilteredOutCount: filter60mMinma.filteredOut.count,
      belowOrEqualMinMatchesFilter60mMinmaFilteredOut:
        bandEvents.belowOrEqualMin.length === filter60mMinma.filteredOut.count,
      classifiedPlusWarmupExcluded: classified + warmupExcludedCount,
      totalSignals: main.signals,
      classifiedPlusWarmupMatchesTotalSignals:
        classified + warmupExcludedCount === main.signals,
    },
    notes: FILTER60M_BANDS_NOTES,
  };

  return { filter60m, prev60mStrata, filter60mMinma, filter60mBands };
}

const NEXT_BAR_BREAK_60M_NOTES =
  "nextBarBreak60m 為 60 分 K「下一根跌破機率」三種口徑，全期 bars_60m 連續序列計算：MAXMA=max(MA5,MA10,MA20)，MA 用 60K 收盤價、每根用含當根收盤的當根 MAXMA、暖身 20 根、MA 跨交易日/跨日夜盤不重置；session 切分與 duration60m 完全相同（日盤 08:45-13:40、夜盤 15:00-04:55 跨午夜同一盤、異常時段 bar 自成 session、休市重複夜盤複本各自為獨立 session 實例）。三種候選口徑：A crossUpSignal 上穿訊號 K（close_i>MAXMA_i 且 close_{i-1}<MAXMA_{i-1}，皆嚴格，且 i-1 與 i 同一 session，與 duration60m 訊號完全一致，盤首不算訊號）；B allAboveMaxma 所有 close_i>MAXMA_i 的 60K（不限前一根狀態，盤首根亦可計入）；C consecutiveAboveMaxma 連續站上（close_i>MAXMA_i 且 close_{i-1}>MAXMA_{i-1}，皆嚴格；前一根不要求同 session，盤首根若上一盤最後一根也站上仍計入 C，只有下一根要求同 session）。下一根必須與本根同一 session：候選在本 session 最後一根（含資料最後一根）時不計入分母，另計 excludedSessionEndCount，故每種口徑 denominator+excludedSessionEndCount=totalCandidates。分母內下一根跌破為 close_{i+1}<MAXMA_{i+1}（嚴格），不跌破為 close_{i+1}>=MAXMA_{i+1}（等於 MAXMA 算不跌破）；nextBarBreak/nextBarNoBreak 的 share（0-1）與 sharePct（%）以 denominator 為分母，分母為 0 時 share/sharePct 為 0。A 另附 durationOne：duration60m 經歷根數=1 的事件拆成真跌破 trueBreakdownCount（下一根同 session 且收盤跌破 MAXMA）與盤尾強制 forcedSessionEndCount（訊號就在 session 最後一根、無下一根），total=trueBreakdownCount+forcedSessionEndCount；勾稽上 A.totalCandidates=duration60m.signals、A.nextBarBreak.count=durationOne.trueBreakdownCount、A.excludedSessionEndCount=durationOne.forcedSessionEndCount、durationOne.total=duration60m.durationExact 第 1 根列的 count。";

/**
 * Next-bar break probability over a continuous 60m bar sequence
 * ordered oldest to newest, under the three candidate calibers
 * in the module header. Pure and read-only.
 */
export function computeNextBarBreak60mStats(
  bars60m: CrossUpBar[],
): NextBarBreak60mStats {
  const maxMa = maxMaSeries(bars60m.map((b) => b.c));
  const assignment = assignSessions(bars60m, false);
  const sessionIds = assignment.ids;
  interface Accumulator {
    totalCandidates: number;
    denominator: number;
    breakCount: number;
    noBreakCount: number;
    excludedSessionEndCount: number;
  }
  const newAccumulator = (): Accumulator => ({
    totalCandidates: 0,
    denominator: 0,
    breakCount: 0,
    noBreakCount: 0,
    excludedSessionEndCount: 0,
  });
  const crossUp = newAccumulator();
  const allAbove = newAccumulator();
  const consecutive = newAccumulator();

  for (let i = 0; i < bars60m.length; i++) {
    const bar = bars60m[i];
    const m = maxMa[i];
    if (!bar || m === null || m === undefined || !(bar.c > m)) continue;
    const prev = i > 0 ? bars60m[i - 1] : undefined;
    const mPrev = i > 0 ? maxMa[i - 1] : null;
    const prevDefined =
      prev !== undefined && mPrev !== null && mPrev !== undefined;
    const isCrossUpSignal =
      prevDefined && prev.c < mPrev && sessionIds[i] === sessionIds[i - 1];
    const isConsecutive = prevDefined && prev.c > mPrev;
    // The next bar must be in the same session; a candidate on
    // the session's last bar (or the data's last bar) has no
    // same-session next bar and is excluded from the denominator.
    const next = bars60m[i + 1];
    const mNext = maxMa[i + 1];
    const hasSameSessionNext =
      next !== undefined &&
      mNext !== null &&
      mNext !== undefined &&
      sessionIds[i + 1] === sessionIds[i];
    const record = (acc: Accumulator) => {
      acc.totalCandidates++;
      if (!hasSameSessionNext || !next || mNext === null || mNext === undefined) {
        acc.excludedSessionEndCount++;
        return;
      }
      acc.denominator++;
      if (next.c < mNext) acc.breakCount++;
      else acc.noBreakCount++;
    };
    record(allAbove);
    if (isCrossUpSignal) record(crossUp);
    if (isConsecutive) record(consecutive);
  }

  const finalize = (acc: Accumulator): NextBarBreak60mGroupStats => ({
    totalCandidates: acc.totalCandidates,
    denominator: acc.denominator,
    nextBarBreak: reasonShare(acc.breakCount, acc.denominator),
    nextBarNoBreak: reasonShare(acc.noBreakCount, acc.denominator),
    excludedSessionEndCount: acc.excludedSessionEndCount,
  });

  // Split the duration60m durationBars = 1 events independently
  // through the shared event scan, so the reconciliation with
  // crossUpSignal holds by construction and is testable.
  const scan = scanEvents(bars60m, maxMa, sessionIds);
  const durationOneEvents = scan.completed.filter(
    (e) => e.durationBars === 1,
  );
  const durationOneTrue = durationOneEvents.filter(
    (e) => e.endKind === "trueBreakdown",
  ).length;

  return {
    crossUpSignal: {
      ...finalize(crossUp),
      durationOne: {
        total: durationOneEvents.length,
        trueBreakdownCount: durationOneTrue,
        forcedSessionEndCount: durationOneEvents.length - durationOneTrue,
      },
    },
    allAboveMaxma: finalize(allAbove),
    consecutiveAboveMaxma: finalize(consecutive),
    notes: NEXT_BAR_BREAK_60M_NOTES,
  };
}

const STRATEGY_60M_MA10_EXIT_NOTES =
  "strategy60mMa10Exit 為 60 分 K 策略回測，全期 bars_60m 連續序列計算：MAXMA=max(MA5,MA10,MA20)、MINMA=min(MA5,MA10,MA20)，MA 用 60K 收盤價、每根用含當根收盤的當根值、暖身 20 根、MA 跨交易日/跨日夜盤不重置；session 切分與 duration60m 完全相同（日盤 08:45-13:40、夜盤 15:00-04:55 跨午夜同一盤、異常時段 bar 自成 session、休市重複夜盤複本各自為獨立 session 實例）。進場：60K 上穿訊號 K 收盤進場（close_i>MAXMA_i 且 close_{i-1}<MAXMA_{i-1}，皆嚴格，且 i-1 與 i 同一 session，session 首根不算訊號，與 duration60m 訊號一致）。每版獨立模擬、同時最多一筆持倉：持倉期間的上穿訊號不重複進場，出場後須等之後新的上穿訊號才再進場（停損盤中出場的那根即使收盤構成上穿訊號也不在同根再進場，最早下一根）。持倉可跨日夜盤與交易日（休市重複夜盤複本亦照序列續抱），不強制盤尾出場。停損（固定不移動，進場下一根起逐根檢查）：版A 停損價=進場那根的 MINMA、版B 停損價=進場那根的 MAXMA、版C 無停損；low<=停損價觸發，出場價=min(停損價,該根 open)（跳空跌破停損價用 open）。停利/出場三版共通：進場後第一根收盤<該根 MA10（嚴格，等於不算）以該根收盤出場；同根停損盤中觸發優先於收盤 MA10 判定。資料結尾仍持倉者以最後一根收盤結算（exitReasons.endOfData，計入交易統計，openAtEndCount 為其筆數；進場即最後一根時持有 0 根、漲幅 0%）。漲幅%=(出場價/進場價-1)*100 毛報酬；netMeanAfterCostPct/netSumAfterCostPctPoints 為每筆扣 0.03% 來回成本後平均與總和（百分點）。持有根數=出場根索引-進場根索引。勝率 winRate 為漲幅>0 占比（lossCount/zeroCount 為漲幅<0/=0 筆數）；平均獲利筆 meanWinPct 只平均漲幅>0 的交易、平均虧損筆 meanLossPct 只平均漲幅<0 的交易；累計漲幅最大回撤 maxDrawdownPctPoints 為依交易順序逐筆累加漲幅%（百分點，起點 0）的最大峰谷回落。停損距離% stopDistancePct=(進場價-停損價)/進場價*100（版C 為 null，exitReasons.stopLoss 亦為 null）。百分位（含中位數）type7；winRate 與出場原因占比分母為該版交易筆數。coverage 為模擬覆蓋的 60K 根數與起訖時間。";

const STRATEGY_60M_COST_PCT = 0.03;

/** MA10 per bar (null during the 10-bar warm-up), rolling sum. */
function ma10Series(closes: number[]): (number | null)[] {
  const out: (number | null)[] = new Array(closes.length).fill(null);
  let sum10 = 0;
  for (let i = 0; i < closes.length; i++) {
    sum10 += closes[i] ?? 0;
    if (i >= 10) sum10 -= closes[i - 10] ?? 0;
    if (i >= 9) out[i] = sum10 / 10;
  }
  return out;
}

interface Strategy60mTrade {
  gainPct: number;
  holdingBars: number;
  reason: Strategy60mExitReason;
  stopDistancePct: number | null;
  entryIndex: number;
  exitIndex: number;
  /** Entry / exit bar start times, epoch ms. */
  entryTs: number;
  exitTs: number;
  entryPrice: number;
  exitPrice: number;
  /** Fixed stop price (null for variant C). */
  stopPrice: number | null;
  /** Open of the exit bar (the fill price on gap-through-stop). */
  exitOpen: number;
}

/**
 * Simulate one variant over the 60m sequence: enter at cross-up
 * signal closes while flat, exit on the fixed stop (intraday,
 * tested first) or the first close below MA10, settle any open
 * position at the last bar's close. See the module header.
 */
function simulateStrategy60mMa10Exit(
  bars: CrossUpBar[],
  maxMa: (number | null)[],
  minMa: (number | null)[],
  ma10: (number | null)[],
  sessionIds: Int32Array,
  stopBasis: Strategy60mMa10ExitVariantStats["stopBasis"],
  stopMode: "intraday" | "close" = "intraday",
): Strategy60mTrade[] {
  const trades: Strategy60mTrade[] = [];
  let position: {
    entryIndex: number;
    entryTs: number;
    entryPrice: number;
    stopPrice: number | null;
    stopDistancePct: number | null;
  } | null = null;
  const closeTrade = (
    exitIndex: number,
    exitPrice: number,
    reason: Strategy60mExitReason,
  ) => {
    if (!position) return;
    const exitBar = bars[exitIndex];
    trades.push({
      gainPct: (exitPrice / position.entryPrice - 1) * 100,
      holdingBars: exitIndex - position.entryIndex,
      reason,
      stopDistancePct: position.stopDistancePct,
      entryIndex: position.entryIndex,
      exitIndex,
      entryTs: position.entryTs,
      exitTs: exitBar?.ts ?? position.entryTs,
      entryPrice: position.entryPrice,
      exitPrice,
      stopPrice: position.stopPrice,
      exitOpen: exitBar?.o ?? exitPrice,
    });
    position = null;
  };
  for (let i = 1; i < bars.length; i++) {
    const bar = bars[i];
    if (!bar) continue;
    if (position) {
      // Holding at this bar's start: test exits only (entry was
      // at an earlier bar's close, so this is entry+1 or later).
      // No same-bar re-entry after an exit on this bar.
      const stopTriggered =
        position.stopPrice !== null &&
        (stopMode === "close"
          ? bar.c < position.stopPrice
          : bar.l <= position.stopPrice);
      if (stopTriggered && position.stopPrice !== null) {
        closeTrade(
          i,
          stopMode === "close"
            ? bar.c
            : Math.min(position.stopPrice, bar.o),
          "stopLoss",
        );
      } else {
        const m10 = ma10[i];
        if (m10 !== null && m10 !== undefined && bar.c < m10) {
          closeTrade(i, bar.c, "ma10Exit");
        }
      }
      continue;
    }
    const m = maxMa[i];
    const mPrev = maxMa[i - 1];
    const prev = bars[i - 1];
    if (
      m === null || m === undefined ||
      mPrev === null || mPrev === undefined ||
      !prev
    ) {
      continue;
    }
    if (!(bar.c > m && prev.c < mPrev)) continue;
    if (sessionIds[i] !== sessionIds[i - 1]) continue;
    const stopPrice =
      stopBasis === "entryMinMa"
        ? (minMa[i] ?? null)
        : stopBasis === "entryMaxMa"
          ? m
          : null;
    position = {
      entryIndex: i,
      entryTs: bar.ts,
      entryPrice: bar.c,
      stopPrice,
      stopDistancePct:
        stopPrice === null ? null : ((bar.c - stopPrice) / bar.c) * 100,
    };
  }
  if (position) {
    const lastIndex = bars.length - 1;
    const lastBar = bars[lastIndex];
    if (lastBar) closeTrade(lastIndex, lastBar.c, "endOfData");
  }
  return trades;
}

function strategy60mVariantStats<V extends string>(
  variant: V,
  label: string,
  stopBasis: Strategy60mMa10ExitVariantStats["stopBasis"],
  trades: Strategy60mTrade[],
): Omit<Strategy60mMa10ExitVariantStats, "variant"> & { variant: V } {
  const gains = trades.map((t) => t.gainPct);
  const gainsSorted = sortedCopy(gains);
  const gainMean = mean(gains);
  const gainSum = gains.reduce((a, b) => a + b, 0);
  const wins = gains.filter((v) => v > 0);
  const losses = gains.filter((v) => v < 0);
  let cumulative = 0;
  let peak = 0;
  let maxDrawdown: number | null = trades.length > 0 ? 0 : null;
  for (const gain of gains) {
    cumulative += gain;
    if (cumulative > peak) peak = cumulative;
    if (maxDrawdown !== null && peak - cumulative > maxDrawdown) {
      maxDrawdown = peak - cumulative;
    }
  }
  const holdings = trades.map((t) => t.holdingBars);
  const countOf = (reason: Strategy60mExitReason) =>
    trades.filter((t) => t.reason === reason).length;
  const stopDistances = trades
    .map((t) => t.stopDistancePct)
    .filter((v): v is number => v !== null);
  return {
    variant,
    label,
    stopBasis,
    trades: trades.length,
    winRate: predicateShare(gains, (v) => v > 0),
    lossCount: losses.length,
    zeroCount: gains.filter((v) => v === 0).length,
    gainPct: {
      mean: gainMean,
      median: percentileType7(gainsSorted, 0.5),
      p10: percentileType7(gainsSorted, 0.1),
      p90: percentileType7(gainsSorted, 0.9),
      sumPctPoints: gainSum,
      netMeanAfterCostPct:
        gainMean === null ? null : gainMean - STRATEGY_60M_COST_PCT,
      netSumAfterCostPctPoints:
        gainSum - STRATEGY_60M_COST_PCT * trades.length,
      min: gainsSorted[0] ?? null,
      max: gainsSorted[gainsSorted.length - 1] ?? null,
      meanWinPct: mean(wins),
      meanLossPct: mean(losses),
      maxDrawdownPctPoints: maxDrawdown,
    },
    holdingBars: {
      mean: mean(holdings),
      median: percentileType7(sortedCopy(holdings), 0.5),
    },
    exitReasons: {
      stopLoss:
        stopBasis === "none"
          ? null
          : reasonShare(countOf("stopLoss"), trades.length),
      ma10Exit: reasonShare(countOf("ma10Exit"), trades.length),
      endOfData: reasonShare(countOf("endOfData"), trades.length),
    },
    openAtEndCount: countOf("endOfData"),
    stopDistancePct:
      stopBasis === "none"
        ? null
        : {
            mean: mean(stopDistances),
            median: percentileType7(sortedCopy(stopDistances), 0.5),
          },
  };
}

/**
 * 60m cross-up strategy backtest over a continuous 60m bar
 * sequence ordered oldest to newest: MA10 take-profit exit with
 * fixed-stop variants A (entry MINMA) / B (entry MAXMA) / C
 * (no stop), positions held across sessions. Pure and read-only.
 */
export function computeStrategy60mMa10ExitStats(
  bars60m: CrossUpBar[],
): Strategy60mMa10ExitStats {
  const closes = bars60m.map((b) => b.c);
  const maxMa = maxMaSeries(closes);
  const minMa = minMaSeries(closes);
  const ma10 = ma10Series(closes);
  const assignment = assignSessions(bars60m, false);
  const variantDefs: {
    variant: "A" | "B" | "C";
    label: string;
    stopBasis: Strategy60mMa10ExitVariantStats["stopBasis"];
  }[] = [
    { variant: "A", label: "版A 停損=進場根MINMA", stopBasis: "entryMinMa" },
    { variant: "B", label: "版B 停損=進場根MAXMA", stopBasis: "entryMaxMa" },
    { variant: "C", label: "版C 無停損", stopBasis: "none" },
  ];
  const firstBar = bars60m[0];
  const lastBar = bars60m[bars60m.length - 1];
  return {
    coverage: {
      barCount: bars60m.length,
      firstBar: firstBar ? barTime(firstBar) : null,
      lastBar: lastBar ? barTime(lastBar) : null,
    },
    costPct: STRATEGY_60M_COST_PCT,
    variants: variantDefs.map(({ variant, label, stopBasis }) =>
      strategy60mVariantStats(
        variant,
        label,
        stopBasis,
        simulateStrategy60mMa10Exit(
          bars60m,
          maxMa,
          minMa,
          ma10,
          assignment.ids,
          stopBasis,
        ),
      ),
    ),
    notes: STRATEGY_60M_MA10_EXIT_NOTES,
  };
}



const STRATEGY_1D_MA10_EXIT_NOTES =
  "strategy1dMa10Exit 為 60 分 K 版A（strategy60mMa10Exit 版A）同方法換日K：全期 bars_1d 連續序列計算，MAXMA=max(MA5,MA10,MA20)、MINMA=min(MA5,MA10,MA20)，MA 用日K收盤價、每根用含本根收盤的本根值、暖身 20 根（MAXMA/MINMA 首值在第 20 根，訊號需本根與前一根 MAXMA 皆已定義）。進場：本根收盤>本根 MAXMA 且前一根收盤<前一根 MAXMA（皆嚴格）的上穿訊號 K 收盤進場、只做多；日K無 session 切分，不要求同 session。同時最多一筆持倉：持倉期間的上穿訊號不重複進場，出場後須等之後新的上穿訊號（停損盤中出場的那根即使收盤構成上穿訊號也不在同根再進場，最早下一根）。停損固定進場根 MINMA 不移動，進場下一根起逐根檢查：低點<=停損價觸發，出場價=min(停損價,該根開盤)（跳空跌破停損價用開盤）。停利出場：進場後第一根收盤<該根 MA10（嚴格，等於不算）以該根收盤出場；同根停損與 MA10 雙觸發時停損優先。資料結尾仍持倉者以最後一根收盤結算（exitReasons.endOfData，計入交易統計，openAtEndCount 為其筆數；進場即最後一根時持有 0 根、漲幅 0%）。漲幅%=(出場價/進場價-1)*100 毛報酬，netMeanAfterCostPct/netSumAfterCostPctPoints 為每筆扣 0.03% 來回成本後平均與總和（百分點）；點數=出場價-進場價（保留小數，停損出場價為進場根 MINMA 可能非整數），淨點數扣每筆 4 點（每邊 2 點）。持有根數=出場根索引-進場根索引（以日K根數計）。勝率 winRate 為漲幅>0 占比（winCount/lossCount/zeroCount 為漲幅>0/<0/=0 筆數）；平均獲利筆/虧損筆只平均漲幅>0/<0 的交易（%與點數同口徑）。最大回撤皆為依交易順序（出場順序）逐筆累加曲線（起點 0）的最大峰谷回落：gainPct.maxDrawdownPctPoints 毛漲幅%（百分點）、maxDrawdownNetPctPoints 每筆先扣 0.03%、points.maxDrawdownGross 毛點數、maxDrawdownNetAfter4PointsCost 每筆先扣 4 點。停損距離% stopDistancePct=(進場價-進場根 MINMA)/進場價*100。百分位（含中位數）type7；winRate 與出場原因占比分母為交易筆數。coverage 為模擬覆蓋的日K根數與起訖時間（bar 起始時間，Asia/Taipei）。與 60K 版A的差別僅在週期（日K vs 60分K）與日K無 session 訊號限制，進出場規則完全相同（重用同一套模擬與統計邏輯）。";

/**
 * Daily-bar variant A over a continuous daily bar sequence
 * ordered oldest to newest: the identical simulation and
 * variant statistics as the 60m variant A (all daily bars in
 * one session, so no same-session signal requirement), plus
 * points P&L. Pure and read-only.
 */
export function computeStrategy1dMa10ExitStats(
  bars1d: CrossUpBar[],
): Strategy1dMa10ExitStats {
  const closes = bars1d.map((b) => b.c);
  const trades = simulateStrategy60mMa10Exit(
    bars1d,
    maxMaSeries(closes),
    minMaSeries(closes),
    ma10Series(closes),
    new Int32Array(bars1d.length),
    "entryMinMa",
  );
  const base = strategy60mVariantStats(
    "1d",
    "日K版A 停損=進場根MINMA",
    "entryMinMa",
    trades,
  );
  const points = trades.map((t) => t.exitPrice - t.entryPrice);
  const pointsSorted = sortedCopy(points);
  const grossSum = points.reduce((a, b) => a + b, 0);
  const grossMean = mean(points);
  const pointWins = points.filter((v) => v > 0);
  const pointLosses = points.filter((v) => v < 0);
  const firstBar = bars1d[0];
  const lastBar = bars1d[bars1d.length - 1];
  return {
    coverage: {
      barCount: bars1d.length,
      firstBar: firstBar ? barTime(firstBar) : null,
      lastBar: lastBar ? barTime(lastBar) : null,
    },
    costPct: STRATEGY_60M_COST_PCT,
    costPointsPerTrade: STRATEGY_60M_POINTS_COST_PER_TRADE,
    trades: base.trades,
    winRate: base.winRate,
    winCount: base.winRate.count,
    lossCount: base.lossCount,
    zeroCount: base.zeroCount,
    gainPct: {
      ...base.gainPct,
      maxDrawdownNetPctPoints: maxDrawdownOf(
        trades.map((t) => t.gainPct - STRATEGY_60M_COST_PCT),
      ),
    },
    points: {
      grossSum,
      netSumAfter4PointsCost:
        grossSum - STRATEGY_60M_POINTS_COST_PER_TRADE * trades.length,
      grossMean,
      netMeanAfter4PointsCost:
        grossMean === null
          ? null
          : grossMean - STRATEGY_60M_POINTS_COST_PER_TRADE,
      grossMedian: percentileType7(pointsSorted, 0.5),
      maxDrawdownGross: maxDrawdownOf(points),
      maxDrawdownNetAfter4PointsCost: maxDrawdownOf(
        points.map((v) => v - STRATEGY_60M_POINTS_COST_PER_TRADE),
      ),
      maxWin: pointsSorted[pointsSorted.length - 1] ?? null,
      maxLoss: pointsSorted[0] ?? null,
      meanWin: mean(pointWins),
      meanLoss: mean(pointLosses),
    },
    holdingBars: base.holdingBars,
    exitReasons: {
      stopLoss: base.exitReasons.stopLoss ?? reasonShare(0, base.trades),
      ma10Exit: base.exitReasons.ma10Exit,
      endOfData: base.exitReasons.endOfData,
    },
    openAtEndCount: base.openAtEndCount,
    stopDistancePct: base.stopDistancePct ?? { mean: null, median: null },
    notes: STRATEGY_1D_MA10_EXIT_NOTES,
  };
}

const CAPITAL_COMPARISON_NOTES =
  "capitalComparison 為日K版A（strategy1dMa10Exit，同一批交易、同一套模擬）與 buy & hold 的同資金（1倍名目曝險）對照，唯讀再彙總，不改策略與資料。策略判定式（與 strategy1dMa10Exit 完全相同）：MAXMA=max(MA5,MA10,MA20)、MINMA=min(MA5,MA10,MA20)，MA 用日K收盤、每根用含本根收盤的本根值、暖身20根；進場為本根收盤>本根MAXMA 且前一根收盤<前一根MAXMA（皆嚴格）的上穿訊號K收盤進場、只做多；停損固定進場根MINMA 不移動，進場下一根起逐根檢查，低點<=停損價觸發、出場價=min(停損價,該根開盤)（開盤<=停損價的跳空用開盤價）；停利出場為進場後第一根收盤<該根MA10（嚴格）以該根收盤出場；同根停損與MA10雙觸發停損優先；持倉不重複進場，出場根不重進、次一根起才可再判定進場；期末仍持倉者以最後一根收盤 mark-to-market 結算（exitReasons.endOfData，計入交易筆數，openAtEndCount 標明；進場即最後一根時只有進場日成本、無價格報酬）。資金曲線起始100於首根日K收盤，每日報酬共 日K根數-1 筆（第 i 根報酬對應第 i-1 根收盤到第 i 根）：策略持倉期間逐日收盤對收盤 mark-to-market，進場日報酬只扣成本、無價格報酬（該日報酬=-成本率，即以乘數(1-成本率)一次扣除），進場次日至出場日逐日報酬=價格/前一日收盤-1（停損出場當日價格用停損出場價 min(停損價,開盤)，MA10與期末結算當日用當日收盤），空手日報酬0，出場日之後不再有該筆報酬。成本A（主口徑）每筆 4點/進場價，成本B每筆0.03%，兩者皆在進場日一次扣除；逐筆複利結果等於 (1-成本率)*出場價/進場價-1。Buy & hold 為同一連續合約日K序列全期持有、逐日收盤報酬複利，起始100於首根收盤、不扣成本（期末倍數=末根收盤/首根收盤，reconciliation.buyHoldMultipleCheck 驗算）；不用加權指數，指數漲幅與本序列的差異來源包括連續合約換月串接價差未調整、期貨基差與股利（除息）影響，未驗證的指數數字不作計算輸入。指標口徑：期末資金與倍數（起始100）、總報酬%、CAGR=(期末倍數^(1/年數)-1)*100，年數=(末日-首日曆天數)/365.25（coverage.calendarDays/years 明示，日期為交易日）；最大回撤%為資金曲線峰谷回落的正值幅度，附高點/低點交易日與資金值（回撤為0時高低點皆為首日）；年化波動=日報酬樣本標準差（ddof=1）*sqrt(252)，報酬筆數=日K根數-1，策略空手日報酬0一併計入；Sharpe 無風險利率0，=日報酬平均/樣本標準差*sqrt(252)；Calmar=CAGR%/最大回撤%。在場占比主定義=有曝險報酬天數/報酬總天數（進場次日至出場日含當日天數總和/報酬筆數），另附進場日至出場日含頭尾持倉K棒數/總K棒數對照（reconciliation）。槓桿版 leveragedStrategyCostA 為實際重算資金曲線（非近似）：每日報酬=槓桿倍數L*策略成本A每日報酬（含成本隨曝險放大、每日再平衡維持固定L），以二分搜尋求L使槓桿版最大回撤%等於 buy & hold 最大回撤%（誤差見 maxDrawdownDifferencePctPoints，目標<0.01個百分點）；最差單筆交易報酬為該筆進場日成本槽與曝險日報酬逐日複利（槓桿版同槽位以L倍日報酬複利），worstTrade 以槓桿前最差選筆並附同筆槓桿後報酬，minLeveragedTradeReturnPct 為槓桿後逐筆最小值。槓桿會同比例放大單日與單筆停損/跳空損失（最差單日報酬見 metrics.worstDailyReturnPct），且未模擬保證金追繳、強制平倉、保證金利息與跳空無法以停損價成交的額外滑價。共同假設與限制：連續合約換月價差未調整（換月日收盤報酬含串接價差）、進場與MA10出場以訊號K收盤價成交、停損以停損價或跳空開盤價成交、成本僅上述兩種假設、無利息/無保證金成本、空手資金不生息、期末未平倉以期末收盤結算。";

/** Trading day (YYYY-MM-DD) of a daily bar: bucket key s when
 * present (s = epochDay(trading day) * 1140 for daily bars),
 * otherwise the bar start's Asia/Taipei calendar date. */
function dailyTradingDate(bar: CrossUpBar): string {
  if (bar.s !== undefined) {
    const epochDay = Math.floor(bar.s / 1140);
    const d = new Date(epochDay * 86400000);
    const pad = (v: number) => String(v).padStart(2, "0");
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  }
  return taipeiDateAndMinute(bar.ts).date;
}

function calendarDaysBetween(firstDate: string, lastDate: string): number {
  const parse = (date: string) => {
    const [y = 1970, m = 1, d = 1] = date.split("-").map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((parse(lastDate) - parse(firstDate)) / 86400000);
}

/**
 * Daily strategy returns (length bars - 1; slot i - 1 is bar i's
 * return versus bar i - 1's close) for one cost basis: the entry
 * bar's slot is exactly -costRate (entry at that close, cost
 * deducted once, no price return that day), exposure slots run
 * from the bar after entry through the exit bar at close-to-close
 * prices (the stop exit day uses the stop fill price instead of
 * that bar's close), and flat days are 0.
 */
function strategyDailyReturns(
  bars1d: CrossUpBar[],
  trades: Strategy60mTrade[],
  costRate: (trade: Strategy60mTrade) => number,
): number[] {
  const returns = new Array<number>(Math.max(bars1d.length - 1, 0)).fill(0);
  for (const trade of trades) {
    if (trade.entryIndex >= 1) {
      returns[trade.entryIndex - 1] = -costRate(trade);
    }
    for (let i = trade.entryIndex + 1; i <= trade.exitIndex; i++) {
      const bar = bars1d[i];
      const prev = bars1d[i - 1];
      if (!bar || !prev) continue;
      const price =
        i === trade.exitIndex && trade.reason === "stopLoss"
          ? trade.exitPrice
          : bar.c;
      returns[i - 1] = price / prev.c - 1;
    }
  }
  return returns;
}

/** Equity-curve metrics from a daily-return series starting at 100
 * on dates[0]; return slot i lands on dates[i + 1]. */
function capitalCurveMetrics(
  label: string,
  costBasis: string,
  returns: number[],
  dates: string[],
  years: number | null,
  exposedReturnDays: number,
): CapitalCurveMetrics {
  const returnCount = returns.length;
  const exposureSharePct =
    returnCount > 0 ? (exposedReturnDays / returnCount) * 100 : null;
  if (dates.length === 0) {
    return {
      label,
      costBasis,
      startingCapital: 100,
      returnCount,
      finalCapital: null,
      finalMultiple: null,
      totalReturnPct: null,
      cagrPct: null,
      maxDrawdownPct: null,
      maxDrawdownPeakDate: null,
      maxDrawdownTroughDate: null,
      maxDrawdownPeakCapital: null,
      maxDrawdownTroughCapital: null,
      dailyReturnMeanPct: null,
      dailyReturnStdDevPct: null,
      annualizedVolatilityPct: null,
      sharpe: null,
      calmar: null,
      worstDailyReturnPct: null,
      worstDailyReturnDate: null,
      bestDailyReturnPct: null,
      bestDailyReturnDate: null,
      exposedReturnDays,
      exposureSharePct,
    };
  }
  let equity = 100;
  let peak = 100;
  let peakDate = dates[0] ?? null;
  let maxDrawdownPct = 0;
  let ddPeakDate = peakDate;
  let ddTroughDate = peakDate;
  let ddPeakCapital = 100;
  let ddTroughCapital = 100;
  let worst: number | null = null;
  let worstDate: string | null = null;
  let best: number | null = null;
  let bestDate: string | null = null;
  for (let i = 0; i < returns.length; i++) {
    const r = returns[i] ?? 0;
    const date = dates[i + 1] ?? null;
    equity *= 1 + r;
    if (equity > peak) {
      peak = equity;
      peakDate = date;
    }
    if (peak > 0) {
      const dd = (1 - equity / peak) * 100;
      if (dd > maxDrawdownPct) {
        maxDrawdownPct = dd;
        ddPeakDate = peakDate;
        ddTroughDate = date;
        ddPeakCapital = peak;
        ddTroughCapital = equity;
      }
    }
    if (worst === null || r < worst) {
      worst = r;
      worstDate = date;
    }
    if (best === null || r > best) {
      best = r;
      bestDate = date;
    }
  }
  const finalCapital = equity;
  const finalMultiple = finalCapital / 100;
  const cagrPct =
    years !== null && years > 0 && finalMultiple > 0
      ? (Math.pow(finalMultiple, 1 / years) - 1) * 100
      : null;
  const meanReturn = mean(returns);
  let stdDev: number | null = null;
  if (returnCount >= 2 && meanReturn !== null) {
    const variance =
      returns.reduce((a, r) => a + (r - meanReturn) * (r - meanReturn), 0) /
      (returnCount - 1);
    stdDev = Math.sqrt(variance);
  }
  return {
    label,
    costBasis,
    startingCapital: 100,
    returnCount,
    finalCapital,
    finalMultiple,
    totalReturnPct: (finalMultiple - 1) * 100,
    cagrPct,
    maxDrawdownPct,
    maxDrawdownPeakDate: ddPeakDate,
    maxDrawdownTroughDate: ddTroughDate,
    maxDrawdownPeakCapital: ddPeakCapital,
    maxDrawdownTroughCapital: ddTroughCapital,
    dailyReturnMeanPct: meanReturn === null ? null : meanReturn * 100,
    dailyReturnStdDevPct: stdDev === null ? null : stdDev * 100,
    annualizedVolatilityPct:
      stdDev === null ? null : stdDev * Math.sqrt(252) * 100,
    sharpe:
      meanReturn === null || stdDev === null || stdDev === 0
        ? null
        : (meanReturn / stdDev) * Math.sqrt(252),
    calmar:
      cagrPct === null || maxDrawdownPct === 0
        ? null
        : cagrPct / maxDrawdownPct,
    worstDailyReturnPct: worst === null ? null : worst * 100,
    worstDailyReturnDate: worstDate,
    bestDailyReturnPct: best === null ? null : best * 100,
    bestDailyReturnDate: bestDate,
    exposedReturnDays,
    exposureSharePct,
  };
}

/** Max drawdown % (positive magnitude) of daily returns scaled by
 * leverage; a non-positive equity counts as a 100% drawdown. */
function leveragedMaxDrawdownPct(returns: number[], leverage: number): number {
  let equity = 100;
  let peak = 100;
  let maxDrawdownPct = 0;
  for (const r of returns) {
    equity *= 1 + leverage * r;
    if (equity <= 0) return 100;
    if (equity > peak) peak = equity;
    const dd = (1 - equity / peak) * 100;
    if (dd > maxDrawdownPct) maxDrawdownPct = dd;
  }
  return maxDrawdownPct;
}

/**
 * Same-capital comparison over a continuous daily bar sequence
 * ordered oldest to newest: the daily variant A strategy under
 * cost A (4 points / entry price) and cost B (0.03%), buy & hold
 * on the identical sequence at no cost, their Sharpe / Calmar
 * comparison, and a leveraged cost-A re-run (constant leverage,
 * daily rebalancing) bisected to the buy & hold maximum
 * drawdown. Pure and read-only; reuses the identical
 * simulateStrategy60mMa10Exit trades as strategy1dMa10Exit.
 */
export function computeCapitalComparisonStats(
  bars1d: CrossUpBar[],
): CapitalComparisonStats {
  const closes = bars1d.map((b) => b.c);
  const trades = simulateStrategy60mMa10Exit(
    bars1d,
    maxMaSeries(closes),
    minMaSeries(closes),
    ma10Series(closes),
    new Int32Array(bars1d.length),
    "entryMinMa",
  );
  const dates = bars1d.map(dailyTradingDate);
  const firstBar = bars1d[0];
  const lastBar = bars1d[bars1d.length - 1];
  const firstDate = dates[0] ?? null;
  const lastDate = dates[dates.length - 1] ?? null;
  const calendarDays =
    firstDate !== null && lastDate !== null
      ? calendarDaysBetween(firstDate, lastDate)
      : null;
  const years = calendarDays === null ? null : calendarDays / 365.25;
  const returnCount = Math.max(bars1d.length - 1, 0);

  const exposedReturnDays = trades.reduce(
    (a, t) => a + (t.exitIndex - t.entryIndex),
    0,
  );
  const holdingBarsInclusive = trades.reduce(
    (a, t) => a + (t.exitIndex - t.entryIndex + 1),
    0,
  );

  const returnsA = strategyDailyReturns(
    bars1d,
    trades,
    (t) => STRATEGY_60M_POINTS_COST_PER_TRADE / t.entryPrice,
  );
  const returnsB = strategyDailyReturns(
    bars1d,
    trades,
    () => STRATEGY_60M_COST_PCT / 100,
  );
  const returnsBuyHold: number[] = [];
  for (let i = 1; i < bars1d.length; i++) {
    const bar = bars1d[i];
    const prev = bars1d[i - 1];
    returnsBuyHold.push(bar && prev ? bar.c / prev.c - 1 : 0);
  }

  const strategyCostA = capitalCurveMetrics(
    "日K版A策略 成本A（每筆4點/進場價）",
    "每筆成本率=4/進場價，進場日以乘數(1-成本率)一次扣除",
    returnsA,
    dates,
    years,
    exposedReturnDays,
  );
  const strategyCostB = capitalCurveMetrics(
    "日K版A策略 成本B（每筆0.03%）",
    "每筆成本率=0.03%，進場日以乘數(1-成本率)一次扣除",
    returnsB,
    dates,
    years,
    exposedReturnDays,
  );
  const buyAndHold = capitalCurveMetrics(
    "Buy & hold（同一連續合約日K序列）",
    "不扣成本",
    returnsBuyHold,
    dates,
    years,
    returnCount,
  );

  const grossPoints = trades.reduce(
    (a, t) => a + (t.exitPrice - t.entryPrice),
    0,
  );
  const totalCostPoints =
    STRATEGY_60M_POINTS_COST_PER_TRADE * trades.length;
  const countOf = (reason: Strategy60mExitReason) =>
    trades.filter((t) => t.reason === reason).length;
  const buyHoldMultipleCheck =
    firstBar && lastBar ? lastBar.c / firstBar.c : null;

  const ratio = (a: number | null, b: number | null) =>
    a === null || b === null || b === 0 ? null : a / b;
  const difference = (a: number | null, b: number | null) =>
    a === null || b === null ? null : a - b;
  const wins = (a: number | null, b: number | null) =>
    a === null || b === null ? null : a > b;

  // Leveraged cost-A curve: bisect the constant leverage whose
  // maximum drawdown matches buy & hold (drawdown is increasing
  // in leverage over the relevant range; the bracket is expanded
  // by doubling, then bisected far past the 0.01pp tolerance).
  const targetMaxDrawdownPct = buyAndHold.maxDrawdownPct;
  let leverage: number | null = null;
  if (
    targetMaxDrawdownPct !== null &&
    targetMaxDrawdownPct > 0 &&
    returnsA.some((r) => r !== 0)
  ) {
    let hi = 1;
    while (
      leveragedMaxDrawdownPct(returnsA, hi) < targetMaxDrawdownPct &&
      hi < 1048576
    ) {
      hi *= 2;
    }
    if (leveragedMaxDrawdownPct(returnsA, hi) >= targetMaxDrawdownPct) {
      let lo = 0;
      for (let iter = 0; iter < 200; iter++) {
        const mid = (lo + hi) / 2;
        if (leveragedMaxDrawdownPct(returnsA, mid) < targetMaxDrawdownPct) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      leverage = (lo + hi) / 2;
    }
  }
  const leveragedMetrics =
    leverage === null
      ? null
      : capitalCurveMetrics(
          "日K版A策略 成本A 槓桿版（每日再平衡）",
          "每日報酬=槓桿倍數L*策略成本A每日報酬，成本隨曝險放大",
          returnsA.map((r) => (leverage ?? 0) * r),
          dates,
          years,
          exposedReturnDays,
        );

  // Per-trade compounded returns over the trade's return slots
  // (entry-day cost slot through the exit day), unleveraged and
  // leveraged, for the worst-trade report.
  const tradeReturnPct = (trade: Strategy60mTrade, scale: number) => {
    let multiple = 1;
    const firstSlot = Math.max(trade.entryIndex - 1, 0);
    const lastSlot = trade.exitIndex - 1;
    for (let slot = firstSlot; slot <= lastSlot; slot++) {
      multiple *= 1 + scale * (returnsA[slot] ?? 0);
    }
    return (multiple - 1) * 100;
  };
  let worstTrade: CapitalWorstTrade | null = null;
  let minLeveragedTradeReturnPct: number | null = null;
  for (const trade of trades) {
    const unleveragedReturnPct = tradeReturnPct(trade, 1);
    const leveragedReturnPct =
      leverage === null ? null : tradeReturnPct(trade, leverage);
    if (
      leveragedReturnPct !== null &&
      (minLeveragedTradeReturnPct === null ||
        leveragedReturnPct < minLeveragedTradeReturnPct)
    ) {
      minLeveragedTradeReturnPct = leveragedReturnPct;
    }
    if (
      worstTrade === null ||
      unleveragedReturnPct < worstTrade.unleveragedReturnPct
    ) {
      worstTrade = {
        entryDate: dates[trade.entryIndex] ?? "",
        exitDate: dates[trade.exitIndex] ?? "",
        entryPrice: trade.entryPrice,
        exitPrice: trade.exitPrice,
        stopPrice: trade.stopPrice,
        exitReason: trade.reason,
        holdingBars: trade.exitIndex - trade.entryIndex,
        unleveragedReturnPct,
        leveragedReturnPct,
      };
    }
  }

  return {
    coverage: {
      barCount: bars1d.length,
      firstDate,
      lastDate,
      firstClose: firstBar ? firstBar.c : null,
      lastClose: lastBar ? lastBar.c : null,
      calendarDays,
      years,
      returnCount,
    },
    reconciliation: {
      trades: trades.length,
      grossPoints,
      costPointsPerTrade: STRATEGY_60M_POINTS_COST_PER_TRADE,
      totalCostPoints,
      netPoints: grossPoints - totalCostPoints,
      exitReasons: {
        stopLoss: countOf("stopLoss"),
        ma10Exit: countOf("ma10Exit"),
        endOfData: countOf("endOfData"),
      },
      openAtEndCount: countOf("endOfData"),
      includesOpenAtEndInTrades: true,
      meanHoldingBars: mean(trades.map((t) => t.exitIndex - t.entryIndex)),
      meanHoldingBarsInclusive: mean(
        trades.map((t) => t.exitIndex - t.entryIndex + 1),
      ),
      exposedReturnDays,
      exposureSharePct:
        returnCount > 0 ? (exposedReturnDays / returnCount) * 100 : null,
      holdingBarsInclusive,
      holdingBarsInclusiveSharePct:
        bars1d.length > 0
          ? (holdingBarsInclusive / bars1d.length) * 100
          : null,
      buyHoldMultipleCheck,
      buyHoldMultipleMatchesFinalMultiple:
        buyHoldMultipleCheck !== null &&
        buyAndHold.finalMultiple !== null &&
        Math.abs(buyHoldMultipleCheck - buyAndHold.finalMultiple) < 1e-9,
    },
    strategyCostA,
    strategyCostB,
    buyAndHold,
    comparison: {
      sharpeStrategyCostA: strategyCostA.sharpe,
      sharpeStrategyCostB: strategyCostB.sharpe,
      sharpeBuyAndHold: buyAndHold.sharpe,
      sharpeCostARatioToBuyAndHold: ratio(
        strategyCostA.sharpe,
        buyAndHold.sharpe,
      ),
      sharpeCostADifferenceToBuyAndHold: difference(
        strategyCostA.sharpe,
        buyAndHold.sharpe,
      ),
      calmarStrategyCostA: strategyCostA.calmar,
      calmarStrategyCostB: strategyCostB.calmar,
      calmarBuyAndHold: buyAndHold.calmar,
      calmarCostARatioToBuyAndHold: ratio(
        strategyCostA.calmar,
        buyAndHold.calmar,
      ),
      calmarCostADifferenceToBuyAndHold: difference(
        strategyCostA.calmar,
        buyAndHold.calmar,
      ),
      strategyCostAWinsSharpe: wins(strategyCostA.sharpe, buyAndHold.sharpe),
      strategyCostAWinsCalmar: wins(strategyCostA.calmar, buyAndHold.calmar),
    },
    leveragedStrategyCostA: {
      leverage,
      targetMaxDrawdownPct,
      maxDrawdownDifferencePctPoints:
        leveragedMetrics?.maxDrawdownPct == null ||
        targetMaxDrawdownPct === null
          ? null
          : Math.abs(leveragedMetrics.maxDrawdownPct - targetMaxDrawdownPct),
      metrics: leveragedMetrics,
      worstDailyReturnPctUnleveraged: strategyCostA.worstDailyReturnPct,
      worstDailyReturnDateUnleveraged: strategyCostA.worstDailyReturnDate,
      worstTrade,
      minLeveragedTradeReturnPct,
    },
    notes: CAPITAL_COMPARISON_NOTES,
  };
}

const STRATEGY_1D_LONG_SHORT_NOTES =
  "strategy1dLongShort 為日K版A（strategy1dMa10Exit）加空方完全對稱版，全期 bars_1d 連續序列計算：MAXMA=max(MA5,MA10,MA20)、MINMA=min(MA5,MA10,MA20)，MA 用日K收盤、每根用含本根收盤的本根值、暖身20根（訊號需本根與前一根 MAXMA/MINMA 皆已定義）；日K無 session 切分。三組各自從頭獨立模擬、同時最多一筆持倉、持倉期間不反手不重複進場、出場根不重進（最早下一根新訊號）、結尾仍持倉以最後一根收盤結算（exitReasons.endOfData 計入統計、openAtEndCount 標明；進場即最後一根時持有0根、獲利0）。多方（longOnly，基準）：本根收盤>本根MAXMA 且前一根收盤<前一根MAXMA（皆嚴格）以訊號K收盤進場；停損固定進場根MINMA 不移動，進場下一根起低點<=停損價觸發、出場價=min(停損價,該根開盤)（跳空跌破用開盤）；停利為進場後第一根收盤<該根MA10（嚴格）以收盤出場；同根雙觸發停損優先。空方（shortOnly，完全鏡像）：本根收盤<本根MINMA 且前一根收盤>前一根MINMA（皆嚴格）以訊號K收盤做空；停損固定進場根MAXMA 不移動，進場下一根起高點>=停損價觸發回補、出場價=max(停損價,該根開盤)（跳空漲過用開盤）；回補為進場後第一根收盤>該根MA10（嚴格）以收盤回補；同根雙觸發停損優先。合併版（combined）為單一狀態機：空手時多空訊號都可進場，持倉中訊號一律不執行（不反手、不加碼），出場後等下一個訊號。被擋訊號 blockedSignals 為持倉期間（含出場那根，出場根不重進）出現、且該組會交易的進場訊號數（純多方只計多方訊號、純空方只計空方訊號、合併版兩者都計）；combinedVsPure 另報合併版多/空筆數與純版差異。獲利%與點數皆依方向帶號：多方=(出場-進場)/進場*100 與出場-進場，空方=(進場-出場)/進場*100 與進場-出場（停損出場價為進場根均線值，點數保留小數）；淨點數扣每筆4點（每邊2點）。勝率為獲利%>0 占比；出場原因占比與勝率分母為該組交易筆數；持有根數=出場根索引-進場根索引（交易日）；點數最大回撤為依交易順序逐筆累加點數曲線（起點0）的最大峰谷回落，毛與扣4點各一；百分位（含中位數）type7。同資金 capital 為1倍名目曝險逐日 mark-to-market，與 capitalComparison 成本A口徑一致：起始100於首根日K收盤、每日報酬共日K根數-1筆，進場日報酬只扣成本（-4/進場價，即乘數(1-4/進場價)一次扣除、無價格報酬），進場次日至出場日逐日報酬多方=價格/前一日收盤-1、空方=-(價格/前一日收盤-1)（逐日再平衡維持1倍名目曝險；停損出場當日價格用停損出場價，多方 min(停損,開盤)、空方 max(停損,開盤)，MA10與結尾結算當日用當日收盤），空手日報酬0；期末倍數/CAGR（年數=(末日-首日曆天數)/365.25）/最大回撤%（正值幅度）/年化波動（日報酬樣本標準差 ddof=1 乘 sqrt(252)，空手0報酬計入）/Sharpe（無風險利率0）/Calmar（CAGR%/最大回撤%）/在場占比（有曝險報酬天數/報酬總天數）口徑同 capitalComparison。注意空方逐筆複利為每日報酬連乘，不等於 (1-4/進場價)*(1+(進場-出場)/進場)（多方因望遠鏡式連乘恰等於 (1-4/進場價)*出場/進場），此為逐日再平衡1倍名目曝險的必然結果。純空方年代拆分 shortOnlyEras 依進場交易日年份分 2011-2015/2016-2020/2021-2023/2024-2026，淨點數扣每筆4點，範圍外進場另計 outsideEraShortTrades/outsideEraShortNetPoints。combinedVsLongOnly 為合併版減純多方（淨/毛點數、Sharpe、資金最大回撤%與淨點數回撤差異為合併減多方，回撤差異為負表示合併版回撤較小）。reconciliation 驗證純多方與 strategy1dMa10Exit 同批日K的筆數/勝場/平均獲利%/毛淨點數/毛點數回撤勾稽，及年代加總與純空方勾稽。共同假設：連續合約換月價差未調整、進場與MA10出場以訊號K收盤成交、停損以停損價或跳空開盤成交、成本僅每筆4點、無利息/保證金成本、空手資金不生息、未模擬保證金追繳與強制平倉。";

interface Strategy1dLongShortTrade {
  side: Strategy1dSide;
  /** Signed by side: short = (entry - exit) / entry * 100. */
  gainPct: number;
  /** Signed by side: short = entry - exit. */
  points: number;
  holdingBars: number;
  reason: Strategy60mExitReason;
  entryIndex: number;
  exitIndex: number;
  entryPrice: number;
  exitPrice: number;
  stopPrice: number;
  stopDistancePct: number;
}

interface Strategy1dLongShortSimulation {
  trades: Strategy1dLongShortTrade[];
  blockedLongSignals: number;
  blockedShortSignals: number;
}

/**
 * Simulate one group (pure long / pure short / combined) over
 * the daily sequence. Long rules are exactly variant A; short
 * rules are the mirror image; the combined machine takes
 * either signal while flat and never reverses. Signals of a
 * traded side arriving while holding (exit bar included) are
 * counted as blocked. See the module header.
 */
function simulateStrategy1dLongShort(
  bars: CrossUpBar[],
  maxMa: (number | null)[],
  minMa: (number | null)[],
  ma10: (number | null)[],
  mode: Strategy1dLongShortGroupStats["variant"],
): Strategy1dLongShortSimulation {
  const trades: Strategy1dLongShortTrade[] = [];
  let blockedLongSignals = 0;
  let blockedShortSignals = 0;
  const takesLong = mode !== "shortOnly";
  const takesShort = mode !== "longOnly";
  let position: {
    side: Strategy1dSide;
    entryIndex: number;
    entryPrice: number;
    stopPrice: number;
    stopDistancePct: number;
  } | null = null;
  const closeTrade = (
    exitIndex: number,
    exitPrice: number,
    reason: Strategy60mExitReason,
  ) => {
    if (!position) return;
    const points =
      position.side === "long"
        ? exitPrice - position.entryPrice
        : position.entryPrice - exitPrice;
    trades.push({
      side: position.side,
      gainPct: (points / position.entryPrice) * 100,
      points,
      holdingBars: exitIndex - position.entryIndex,
      reason,
      entryIndex: position.entryIndex,
      exitIndex,
      entryPrice: position.entryPrice,
      exitPrice,
      stopPrice: position.stopPrice,
      stopDistancePct: position.stopDistancePct,
    });
    position = null;
  };
  for (let i = 1; i < bars.length; i++) {
    const bar = bars[i];
    const prev = bars[i - 1];
    if (!bar || !prev) continue;
    const max = maxMa[i];
    const maxPrev = maxMa[i - 1];
    const min = minMa[i];
    const minPrev = minMa[i - 1];
    const longSignal =
      max !== null && max !== undefined &&
      maxPrev !== null && maxPrev !== undefined &&
      bar.c > max && prev.c < maxPrev;
    const shortSignal =
      min !== null && min !== undefined &&
      minPrev !== null && minPrev !== undefined &&
      bar.c < min && prev.c > minPrev;
    if (position) {
      if (takesLong && longSignal) blockedLongSignals++;
      if (takesShort && shortSignal) blockedShortSignals++;
      const m10 = ma10[i];
      if (position.side === "long") {
        if (bar.l <= position.stopPrice) {
          closeTrade(i, Math.min(position.stopPrice, bar.o), "stopLoss");
        } else if (m10 !== null && m10 !== undefined && bar.c < m10) {
          closeTrade(i, bar.c, "ma10Exit");
        }
      } else {
        if (bar.h >= position.stopPrice) {
          closeTrade(i, Math.max(position.stopPrice, bar.o), "stopLoss");
        } else if (m10 !== null && m10 !== undefined && bar.c > m10) {
          closeTrade(i, bar.c, "ma10Exit");
        }
      }
      continue;
    }
    if (takesLong && longSignal && min !== null && min !== undefined) {
      position = {
        side: "long",
        entryIndex: i,
        entryPrice: bar.c,
        stopPrice: min,
        stopDistancePct: ((bar.c - min) / bar.c) * 100,
      };
    } else if (
      takesShort && shortSignal && max !== null && max !== undefined
    ) {
      position = {
        side: "short",
        entryIndex: i,
        entryPrice: bar.c,
        stopPrice: max,
        stopDistancePct: ((max - bar.c) / bar.c) * 100,
      };
    }
  }
  if (position) {
    const lastIndex = bars.length - 1;
    const lastBar = bars[lastIndex];
    if (lastBar) closeTrade(lastIndex, lastBar.c, "endOfData");
  }
  return { trades, blockedLongSignals, blockedShortSignals };
}

/**
 * Daily returns (length bars - 1) for one long/short group at
 * 1x notional exposure, capitalComparison cost-A caliber: the
 * entry bar's slot is exactly -4 / entry price, exposure slots
 * run from the bar after entry through the exit bar (stop day
 * at the stop fill, otherwise close-to-close), short exposure
 * returns negate the price return, flat days are 0.
 */
function strategy1dLongShortDailyReturns(
  bars1d: CrossUpBar[],
  trades: Strategy1dLongShortTrade[],
): number[] {
  const returns = new Array<number>(Math.max(bars1d.length - 1, 0)).fill(0);
  for (const trade of trades) {
    if (trade.entryIndex >= 1) {
      returns[trade.entryIndex - 1] =
        -STRATEGY_60M_POINTS_COST_PER_TRADE / trade.entryPrice;
    }
    for (let i = trade.entryIndex + 1; i <= trade.exitIndex; i++) {
      const bar = bars1d[i];
      const prev = bars1d[i - 1];
      if (!bar || !prev) continue;
      const price =
        i === trade.exitIndex && trade.reason === "stopLoss"
          ? trade.exitPrice
          : bar.c;
      const priceReturn = price / prev.c - 1;
      returns[i - 1] = trade.side === "long" ? priceReturn : -priceReturn;
    }
  }
  return returns;
}

function strategy1dLongShortGroupStats(
  variant: Strategy1dLongShortGroupStats["variant"],
  label: string,
  sim: Strategy1dLongShortSimulation,
  bars1d: CrossUpBar[],
  dates: string[],
  years: number | null,
): Strategy1dLongShortGroupStats {
  const trades = sim.trades;
  const gains = trades.map((t) => t.gainPct);
  const gainsSorted = sortedCopy(gains);
  const points = trades.map((t) => t.points);
  const pointsSorted = sortedCopy(points);
  const grossSum = points.reduce((a, b) => a + b, 0);
  const grossMean = mean(points);
  const countOf = (reason: Strategy60mExitReason) =>
    trades.filter((t) => t.reason === reason).length;
  const exposedReturnDays = trades.reduce(
    (a, t) => a + (t.exitIndex - t.entryIndex),
    0,
  );
  return {
    variant,
    label,
    trades: trades.length,
    longTrades: trades.filter((t) => t.side === "long").length,
    shortTrades: trades.filter((t) => t.side === "short").length,
    winRate: predicateShare(gains, (v) => v > 0),
    winCount: gains.filter((v) => v > 0).length,
    lossCount: gains.filter((v) => v < 0).length,
    zeroCount: gains.filter((v) => v === 0).length,
    gainPct: {
      mean: mean(gains),
      median: percentileType7(gainsSorted, 0.5),
      sumPctPoints: gains.reduce((a, b) => a + b, 0),
      min: gainsSorted[0] ?? null,
      max: gainsSorted[gainsSorted.length - 1] ?? null,
      meanWinPct: mean(gains.filter((v) => v > 0)),
      meanLossPct: mean(gains.filter((v) => v < 0)),
    },
    points: {
      grossSum,
      netSumAfter4PointsCost:
        grossSum - STRATEGY_60M_POINTS_COST_PER_TRADE * trades.length,
      grossMean,
      netMeanAfter4PointsCost:
        grossMean === null
          ? null
          : grossMean - STRATEGY_60M_POINTS_COST_PER_TRADE,
      grossMedian: percentileType7(pointsSorted, 0.5),
      maxDrawdownGross: maxDrawdownOf(points),
      maxDrawdownNetAfter4PointsCost: maxDrawdownOf(
        points.map((v) => v - STRATEGY_60M_POINTS_COST_PER_TRADE),
      ),
      maxWin: pointsSorted[pointsSorted.length - 1] ?? null,
      maxLoss: pointsSorted[0] ?? null,
      meanWin: mean(points.filter((v) => v > 0)),
      meanLoss: mean(points.filter((v) => v < 0)),
    },
    holdingBars: {
      mean: mean(trades.map((t) => t.holdingBars)),
      median: percentileType7(
        sortedCopy(trades.map((t) => t.holdingBars)),
        0.5,
      ),
    },
    exitReasons: {
      stopLoss: reasonShare(countOf("stopLoss"), trades.length),
      ma10Exit: reasonShare(countOf("ma10Exit"), trades.length),
      endOfData: reasonShare(countOf("endOfData"), trades.length),
    },
    openAtEndCount: countOf("endOfData"),
    stopDistancePct: {
      mean: mean(trades.map((t) => t.stopDistancePct)),
      median: percentileType7(
        sortedCopy(trades.map((t) => t.stopDistancePct)),
        0.5,
      ),
    },
    blockedSignals: {
      long: sim.blockedLongSignals,
      short: sim.blockedShortSignals,
      total: sim.blockedLongSignals + sim.blockedShortSignals,
    },
    capital: capitalCurveMetrics(
      `${label} 同資金1倍名目（成本每筆4點/進場價）`,
      "每筆成本率=4/進場價，進場日以乘數(1-成本率)一次扣除；空方每日報酬=-(價格/前一日收盤-1)",
      strategy1dLongShortDailyReturns(bars1d, trades),
      dates,
      years,
      exposedReturnDays,
    ),
  };
}

const STRATEGY_1D_SHORT_ERAS: { label: string; fromYear: number; toYear: number }[] = [
  { label: "2011-2015", fromYear: 2011, toYear: 2015 },
  { label: "2016-2020", fromYear: 2016, toYear: 2020 },
  { label: "2021-2023", fromYear: 2021, toYear: 2023 },
  { label: "2024-2026", fromYear: 2024, toYear: 2026 },
];

/**
 * Daily variant A plus symmetric short side over a continuous
 * daily bar sequence ordered oldest to newest: pure long
 * (identical rules to strategy1dMa10Exit, reconciled against
 * it), pure short (exact mirror), and the combined single
 * state machine, each with signed statistics and the
 * same-capital 1x-notional curve, plus the pure-short era
 * split and combined differences. Pure and read-only.
 */
export function computeStrategy1dLongShortStats(
  bars1d: CrossUpBar[],
): Strategy1dLongShortStats {
  const closes = bars1d.map((b) => b.c);
  const maxMa = maxMaSeries(closes);
  const minMa = minMaSeries(closes);
  const ma10 = ma10Series(closes);
  const dates = bars1d.map(dailyTradingDate);
  const firstBar = bars1d[0];
  const lastBar = bars1d[bars1d.length - 1];
  const firstDate = dates[0] ?? null;
  const lastDate = dates[dates.length - 1] ?? null;
  const calendarDays =
    firstDate !== null && lastDate !== null
      ? calendarDaysBetween(firstDate, lastDate)
      : null;
  const years = calendarDays === null ? null : calendarDays / 365.25;

  const longSim = simulateStrategy1dLongShort(
    bars1d, maxMa, minMa, ma10, "longOnly",
  );
  const shortSim = simulateStrategy1dLongShort(
    bars1d, maxMa, minMa, ma10, "shortOnly",
  );
  const combinedSim = simulateStrategy1dLongShort(
    bars1d, maxMa, minMa, ma10, "combined",
  );
  const longOnly = strategy1dLongShortGroupStats(
    "longOnly", "純多方（日K版A基準）", longSim, bars1d, dates, years,
  );
  const shortOnly = strategy1dLongShortGroupStats(
    "shortOnly", "純空方（對稱版）", shortSim, bars1d, dates, years,
  );
  const combined = strategy1dLongShortGroupStats(
    "combined", "多空合併（單一狀態機）", combinedSim, bars1d, dates, years,
  );

  const entryYearOf = (trade: Strategy1dLongShortTrade): number | null => {
    const date = dates[trade.entryIndex];
    if (!date) return null;
    const year = Number(date.slice(0, 4));
    return Number.isFinite(year) ? year : null;
  };
  const shortOnlyEras = STRATEGY_1D_SHORT_ERAS.map((era) => {
    const eraTrades = shortSim.trades.filter((t) => {
      const year = entryYearOf(t);
      return year !== null && year >= era.fromYear && year <= era.toYear;
    });
    const eraGains = eraTrades.map((t) => t.gainPct);
    const eraGross = eraTrades.reduce((a, t) => a + t.points, 0);
    const eraNet =
      eraGross - STRATEGY_60M_POINTS_COST_PER_TRADE * eraTrades.length;
    return {
      label: era.label,
      fromYear: era.fromYear,
      toYear: era.toYear,
      trades: eraTrades.length,
      winRate: predicateShare(eraGains, (v) => v > 0),
      winCount: eraGains.filter((v) => v > 0).length,
      grossSumPoints: eraGross,
      netSumPoints: eraNet,
      netMeanPoints:
        eraTrades.length > 0 ? eraNet / eraTrades.length : null,
      gainPctMean: mean(eraGains),
      gainPctMedian: percentileType7(sortedCopy(eraGains), 0.5),
    };
  });
  const outsideEraTrades = shortSim.trades.filter((t) => {
    const year = entryYearOf(t);
    return (
      year === null ||
      !STRATEGY_1D_SHORT_ERAS.some(
        (era) => year >= era.fromYear && year <= era.toYear,
      )
    );
  });
  const outsideEraShortNetPoints =
    outsideEraTrades.reduce((a, t) => a + t.points, 0) -
    STRATEGY_60M_POINTS_COST_PER_TRADE * outsideEraTrades.length;

  const difference = (a: number | null, b: number | null) =>
    a === null || b === null ? null : a - b;
  const close = (a: number | null, b: number | null) =>
    a === null || b === null
      ? a === b
      : Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));

  const baseline = computeStrategy1dMa10ExitStats(bars1d);
  const eraShortTrades = shortOnlyEras.reduce((a, e) => a + e.trades, 0);
  const eraNetPoints = shortOnlyEras.reduce(
    (a, e) => a + e.netSumPoints,
    0,
  );

  return {
    coverage: {
      barCount: bars1d.length,
      firstDate,
      lastDate,
      firstBar: firstBar ? barTime(firstBar) : null,
      lastBar: lastBar ? barTime(lastBar) : null,
      calendarDays,
      years,
      returnCount: Math.max(bars1d.length - 1, 0),
    },
    costPointsPerTrade: STRATEGY_60M_POINTS_COST_PER_TRADE,
    longOnly,
    shortOnly,
    combined,
    combinedVsPure: {
      combinedLongTrades: combined.longTrades,
      pureLongTrades: longOnly.longTrades,
      longTradeDifference: combined.longTrades - longOnly.longTrades,
      combinedShortTrades: combined.shortTrades,
      pureShortTrades: shortOnly.shortTrades,
      shortTradeDifference: combined.shortTrades - shortOnly.shortTrades,
      blockedLongSignals: combined.blockedSignals.long,
      blockedShortSignals: combined.blockedSignals.short,
      blockedTotalSignals: combined.blockedSignals.total,
    },
    shortOnlyEras,
    outsideEraShortTrades: outsideEraTrades.length,
    outsideEraShortNetPoints,
    combinedVsLongOnly: {
      grossPointsDifference:
        combined.points.grossSum - longOnly.points.grossSum,
      netPointsDifference:
        combined.points.netSumAfter4PointsCost -
        longOnly.points.netSumAfter4PointsCost,
      sharpeCombined: combined.capital.sharpe,
      sharpeLongOnly: longOnly.capital.sharpe,
      sharpeDifference: difference(
        combined.capital.sharpe,
        longOnly.capital.sharpe,
      ),
      capitalMaxDrawdownPctCombined: combined.capital.maxDrawdownPct,
      capitalMaxDrawdownPctLongOnly: longOnly.capital.maxDrawdownPct,
      capitalMaxDrawdownPctDifference: difference(
        combined.capital.maxDrawdownPct,
        longOnly.capital.maxDrawdownPct,
      ),
      pointsMaxDrawdownNetCombined:
        combined.points.maxDrawdownNetAfter4PointsCost,
      pointsMaxDrawdownNetLongOnly:
        longOnly.points.maxDrawdownNetAfter4PointsCost,
      pointsMaxDrawdownNetDifference: difference(
        combined.points.maxDrawdownNetAfter4PointsCost,
        longOnly.points.maxDrawdownNetAfter4PointsCost,
      ),
      finalMultipleCombined: combined.capital.finalMultiple,
      finalMultipleLongOnly: longOnly.capital.finalMultiple,
      cagrPctDifference: difference(
        combined.capital.cagrPct,
        longOnly.capital.cagrPct,
      ),
    },
    reconciliation: {
      longOnlyTrades: longOnly.trades,
      strategy1dMa10ExitTrades: baseline.trades,
      tradesMatch: longOnly.trades === baseline.trades,
      longOnlyWinCount: longOnly.winCount,
      strategy1dMa10ExitWinCount: baseline.winCount,
      winCountMatch: longOnly.winCount === baseline.winCount,
      longOnlyGainPctMean: longOnly.gainPct.mean,
      strategy1dMa10ExitGainPctMean: baseline.gainPct.mean,
      gainPctMeanMatch: close(longOnly.gainPct.mean, baseline.gainPct.mean),
      longOnlyGrossPoints: longOnly.points.grossSum,
      strategy1dMa10ExitGrossPoints: baseline.points.grossSum,
      grossPointsMatch: close(
        longOnly.points.grossSum,
        baseline.points.grossSum,
      ),
      longOnlyNetPoints: longOnly.points.netSumAfter4PointsCost,
      strategy1dMa10ExitNetPoints: baseline.points.netSumAfter4PointsCost,
      netPointsMatch: close(
        longOnly.points.netSumAfter4PointsCost,
        baseline.points.netSumAfter4PointsCost,
      ),
      longOnlyPointsMaxDrawdownGross: longOnly.points.maxDrawdownGross,
      strategy1dMa10ExitPointsMaxDrawdownGross:
        baseline.points.maxDrawdownGross,
      pointsMaxDrawdownGrossMatch: close(
        longOnly.points.maxDrawdownGross,
        baseline.points.maxDrawdownGross,
      ),
      eraShortTrades,
      eraNetPoints,
      shortOnlyNetPoints: shortOnly.points.netSumAfter4PointsCost,
      erasMatchShortOnly:
        eraShortTrades + outsideEraTrades.length === shortOnly.trades &&
        close(
          eraNetPoints + outsideEraShortNetPoints,
          shortOnly.points.netSumAfter4PointsCost,
        ),
    },
    notes: STRATEGY_1D_LONG_SHORT_NOTES,
  };
}

const DAILY_EXIT_SWEEP_NOTES =
  "dailyExitSweep 為日K版A（strategy1dMa10Exit）出場掃描＋分批出場：全期 bars_1d 連續序列，七版各自從頭真重跑（出場時點不同會改變後續可進場訊號，不是事後改出場價）。進場與停損口徑七版完全相同且與基準一致：MAXMA=max(MA5,MA10,MA20)、MINMA=min(MA5,MA10,MA20)，MA 用日K收盤、每根用含本根收盤的本根值、暖身20根、跨換月串接不調整；本根收盤>本根MAXMA 且前根收盤<前根MAXMA（皆嚴格）以訊號K收盤進場、只做多；停損固定進場根MINMA 不移動，進場根當天不檢查停損與出場線（進場在收盤），自次一根起逐根檢查，任一根低點<=停損價盤中出場、出場價=min(停損價,該根開盤)（跳空開低用開盤）；持倉不重複進場，出場根不重進、次一根起才可再判定進場。單線五版（ma5/ma10基準/ma20/maxma/minma）出場線為進場後第一根收盤<當根該線（嚴格小於，等於不算）以該根收盤出場；同根停損與出場線雙觸發停損優先。分批兩版（splitMa10Ma20/splitMa10Minma）：第一根收盤<MA10 先出一半（該根收盤價），剩下一半等收盤<MA20 或<MINMA 出場；若第一段出場同根收盤也已<第二段線，剩餘半倉同根同價一併出場（兩段皆出場線）；第二段線在第一段出場前先被跌破不觸發任何出場。分批版停損：初始固定MINMA 盤中停損對全倉有效，出一半後剩餘半倉仍受同一停損價保護（低點觸及以min(停損價,開盤)出清剩餘），同根雙觸發停損優先。出場分類：單線版 stopLoss/exitLine；分批版 fullStopLoss（未分批即全倉停損）/partialThenStopLoss（先出一半、剩餘停損）/bothExitLine（兩段皆出場線）。未平倉處理與 strategy1dMa10Exit 不同：資料結尾仍持倉者不以最後收盤結算、不計入已平倉統計，另列 openAtEnd（進場日/價/停損/剩餘比例/已出一半的日期價與已實現點數/目前浮動點數=剩餘比例*(最後收盤-進場價)/浮動%=浮動點數/進場價*100/合計mark-to-market點數）；分批版已出一半但剩餘未平倉整筆同樣不計入已平倉。筆數以一筆完整交易計（分批版兩段合一筆），勝率=整筆毛點數>0 占比；毛點數單線版=出場價-進場價（保留小數，停損出場價為進場根MINMA 可能非整數），分批版=0.5*(第一段出場-進場)+0.5*(第二段出場-進場)，加權出場價=兩段出場價平均。平均%/中位數%為逐筆毛點數/進場價*100。成本：淨值扣每筆4點（netSumAfter4PointsCost/netMeanAfter4PointsCost），分批版另給扣每筆6點（netSumAfter6PointsCost/netMeanAfter6PointsCost），單線版該兩欄為null。點數最大回撤 maxDrawdownNetAfter4Points 為已平倉交易依出場順序逐筆累加（毛點數-4）曲線（起點0）的最大峰谷回落。持有中位數天 holdingBars.median 為（最後）出場根index-進場根index 的中位數（type7，另附平均）。最大單筆 largestTrade 為毛點數最大的一筆（同值取先出場者）附進場日/（最後）出場日/分批第一段出場日/進場價/加權出場價；netSumAfter4ExcludingLargestTrade 為扣掉該筆整筆後剩餘交易的扣4淨總=(毛總-最大單筆毛點數)-4*(筆數-1)。年代拆分 eras 依（最後）出場年分2011-2015/2016-2020/2021-2023/2024-2026，netPointsAfter4 為該年代已平倉扣4淨點數合計（附筆數），範圍外另計 outsideEraTrades/outsideEraNetPointsAfter4。回吐 giveBack：逐筆（持有期間最高收盤-加權出場價）與（持有期間最高價-加權出場價），最高收盤/最高價取進場根至（最後）出場根含兩端的日K收盤/high 最大值，%以進場價為分母，報已平倉平均每筆點數與%（byHighestClose/byHighestHigh）。latestBar 為最新一根日K的日期/開高低收/MA5/MA10/MA20/MAXMA/MINMA（暖身不足為null）與最新收盤距MAXMA 的點數差 closeMinusMaxMaPoints=收盤-MAXMA、%差 closeMinusMaxMaPct=(收盤/MAXMA-1)*100；baseline 為MA10基準版目前空手（holding=false）或持倉狀態。勾稽 reconciliation：baseline 為全期MA10版已平倉數字，strategy1dMa10Exit 為既有日K版A同批日K的數字（該版結尾未平倉以最後收盤結算計入），兩者差異 baselineMinusStrategy1d* 在基準空手時全為0、持倉時為被排除的未平倉結算影響；through20261214 為MA10版截到2026-12-14（含）以前日K重跑的勾稽，expectedTrades=276、expectedNetPointsAfter4Rounded=23831，matchesExpected 為筆數=276 且扣4淨總四捨五入=23831，dataExtendsBeyond20261214 標明資料是否已更新到該日之後。coverage 為日K根數與首末交易日。";

const DAILY_EXIT_SWEEP_ERAS = [
  { label: "2011-2015", fromYear: 2011, toYear: 2015 },
  { label: "2016-2020", fromYear: 2016, toYear: 2020 },
  { label: "2021-2023", fromYear: 2021, toYear: 2023 },
  { label: "2024-2026", fromYear: 2024, toYear: 2026 },
] as const;

const DAILY_EXIT_SWEEP_CUTOFF_DATE = "2026-12-14";
const DAILY_EXIT_SWEEP_EXPECTED_TRADES = 276;
const DAILY_EXIT_SWEEP_EXPECTED_NET_ROUNDED = 23831;
const DAILY_EXIT_SWEEP_COST_POINTS = 4;
const DAILY_EXIT_SWEEP_SPLIT_ALT_COST_POINTS = 6;

/** Simple moving average per bar (null during the period-1 warm-up). */
function movingAverageSeries(
  closes: number[],
  period: number,
): (number | null)[] {
  const out: (number | null)[] = new Array(closes.length).fill(null);
  let sum = 0;
  for (let i = 0; i < closes.length; i++) {
    sum += closes[i] ?? 0;
    if (i >= period) sum -= closes[i - period] ?? 0;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

type DailyExitSweepCategory =
  | "stopLoss"
  | "exitLine"
  | "fullStopLoss"
  | "partialThenStopLoss"
  | "bothExitLine";

interface DailyExitSweepTradeInternal {
  entryIndex: number;
  exitIndex: number;
  entryDate: string;
  exitDate: string;
  firstExitDate: string | null;
  entryPrice: number;
  weightedExitPrice: number;
  grossPoints: number;
  gainPct: number;
  holdingBars: number;
  category: DailyExitSweepCategory;
  highestClose: number;
  highestHigh: number;
}

interface DailyExitSweepOpenInternal {
  entryIndex: number;
  entryDate: string;
  entryPrice: number;
  stopPrice: number;
  partialExitIndex: number | null;
  partialExitPrice: number | null;
}

/**
 * Simulate one dailyExitSweep variant: daily variant A entry and
 * fixed entry-MINMA intraday stop, exiting on the first close
 * below firstLine (single) or half there and half on the first
 * close below secondLine (split, same-bar second trigger exits
 * the rest at the same close). The stop is tested first on
 * every bar after entry and covers the full position before a
 * partial exit and the remaining half after it. A position open
 * at the data end is returned unsettled, never closed here.
 */
function simulateDailyExitSweep(
  bars: CrossUpBar[],
  dates: string[],
  maxMa: (number | null)[],
  minMa: (number | null)[],
  firstLine: (number | null)[],
  secondLine: (number | null)[] | null,
): {
  closed: DailyExitSweepTradeInternal[];
  open: DailyExitSweepOpenInternal | null;
} {
  const closed: DailyExitSweepTradeInternal[] = [];
  let position: {
    entryIndex: number;
    entryPrice: number;
    stopPrice: number;
    partialExitIndex: number | null;
    partialExitPrice: number | null;
  } | null = null;
  const closeTrade = (
    exitIndex: number,
    weightedExitPrice: number,
    category: DailyExitSweepCategory,
  ) => {
    if (!position) return;
    let highestClose = -Infinity;
    let highestHigh = -Infinity;
    for (let k = position.entryIndex; k <= exitIndex; k++) {
      const bar = bars[k];
      if (!bar) continue;
      if (bar.c > highestClose) highestClose = bar.c;
      if (bar.h > highestHigh) highestHigh = bar.h;
    }
    const grossPoints = weightedExitPrice - position.entryPrice;
    closed.push({
      entryIndex: position.entryIndex,
      exitIndex,
      entryDate: dates[position.entryIndex] ?? "",
      exitDate: dates[exitIndex] ?? "",
      firstExitDate:
        position.partialExitIndex === null
          ? null
          : (dates[position.partialExitIndex] ?? null),
      entryPrice: position.entryPrice,
      weightedExitPrice,
      grossPoints,
      gainPct: (grossPoints / position.entryPrice) * 100,
      holdingBars: exitIndex - position.entryIndex,
      category,
      highestClose,
      highestHigh,
    });
    position = null;
  };
  for (let i = 1; i < bars.length; i++) {
    const bar = bars[i];
    if (!bar) continue;
    if (position) {
      // Holding at this bar's start (entry was at an earlier
      // close): exits only, no same-bar re-entry after an exit.
      if (bar.l <= position.stopPrice) {
        const fill = Math.min(position.stopPrice, bar.o);
        if (secondLine === null) {
          closeTrade(i, fill, "stopLoss");
        } else if (position.partialExitPrice === null) {
          closeTrade(i, fill, "fullStopLoss");
        } else {
          closeTrade(
            i,
            (position.partialExitPrice + fill) / 2,
            "partialThenStopLoss",
          );
        }
        continue;
      }
      if (secondLine === null) {
        const line = firstLine[i];
        if (line !== null && line !== undefined && bar.c < line) {
          closeTrade(i, bar.c, "exitLine");
        }
        continue;
      }
      if (position.partialExitPrice === null) {
        const line = firstLine[i];
        if (line !== null && line !== undefined && bar.c < line) {
          position.partialExitIndex = i;
          position.partialExitPrice = bar.c;
          const second = secondLine[i];
          if (second !== null && second !== undefined && bar.c < second) {
            // Both lines broken on the same close: the remaining
            // half exits at the same price.
            closeTrade(i, bar.c, "bothExitLine");
          }
        }
        continue;
      }
      const second = secondLine[i];
      if (second !== null && second !== undefined && bar.c < second) {
        closeTrade(
          i,
          (position.partialExitPrice + bar.c) / 2,
          "bothExitLine",
        );
      }
      continue;
    }
    const m = maxMa[i];
    const mPrev = maxMa[i - 1];
    const prev = bars[i - 1];
    const stopPrice = minMa[i];
    if (
      m === null || m === undefined ||
      mPrev === null || mPrev === undefined ||
      stopPrice === null || stopPrice === undefined ||
      !prev
    ) {
      continue;
    }
    if (!(bar.c > m && prev.c < mPrev)) continue;
    position = {
      entryIndex: i,
      entryPrice: bar.c,
      stopPrice,
      partialExitIndex: null,
      partialExitPrice: null,
    };
  }
  const open: DailyExitSweepOpenInternal | null = position
    ? {
        entryIndex: position.entryIndex,
        entryDate: dates[position.entryIndex] ?? "",
        entryPrice: position.entryPrice,
        stopPrice: position.stopPrice,
        partialExitIndex: position.partialExitIndex,
        partialExitPrice: position.partialExitPrice,
      }
    : null;
  return { closed, open };
}

function dailyExitSweepVariantStats(
  bars: CrossUpBar[],
  key: DailyExitSweepKey,
): DailyExitSweepVariantStats {
  const closes = bars.map((b) => b.c);
  const ma5 = movingAverageSeries(closes, 5);
  const ma10 = movingAverageSeries(closes, 10);
  const ma20 = movingAverageSeries(closes, 20);
  const maxMa = maxMaSeries(closes);
  const minMa = minMaSeries(closes);
  const dates = bars.map(dailyTradingDate);
  const defs: Record<
    DailyExitSweepKey,
    {
      label: string;
      isSplit: boolean;
      firstExitLine: string;
      secondExitLine: string | null;
      firstLine: (number | null)[];
      secondLine: (number | null)[] | null;
    }
  > = {
    ma5: {
      label: "收盤跌破MA5出場",
      isSplit: false,
      firstExitLine: "MA5",
      secondExitLine: null,
      firstLine: ma5,
      secondLine: null,
    },
    ma10: {
      label: "收盤跌破MA10出場（基準）",
      isSplit: false,
      firstExitLine: "MA10",
      secondExitLine: null,
      firstLine: ma10,
      secondLine: null,
    },
    ma20: {
      label: "收盤跌破MA20出場",
      isSplit: false,
      firstExitLine: "MA20",
      secondExitLine: null,
      firstLine: ma20,
      secondLine: null,
    },
    maxma: {
      label: "收盤跌破MAXMA出場",
      isSplit: false,
      firstExitLine: "MAXMA",
      secondExitLine: null,
      firstLine: maxMa,
      secondLine: null,
    },
    minma: {
      label: "收盤跌破MINMA出場",
      isSplit: false,
      firstExitLine: "MINMA",
      secondExitLine: null,
      firstLine: minMa,
      secondLine: null,
    },
    splitMa10Ma20: {
      label: "分批：跌破MA10出一半、跌破MA20出剩餘",
      isSplit: true,
      firstExitLine: "MA10",
      secondExitLine: "MA20",
      firstLine: ma10,
      secondLine: ma20,
    },
    splitMa10Minma: {
      label: "分批：跌破MA10出一半、跌破MINMA出剩餘",
      isSplit: true,
      firstExitLine: "MA10",
      secondExitLine: "MINMA",
      firstLine: ma10,
      secondLine: minMa,
    },
  };
  const def = defs[key];
  const { closed, open } = simulateDailyExitSweep(
    bars,
    dates,
    maxMa,
    minMa,
    def.firstLine,
    def.secondLine,
  );
  const gross = closed.map((t) => t.grossPoints);
  const grossSum = gross.reduce((a, b) => a + b, 0);
  const grossMean = mean(gross);
  const gains = closed.map((t) => t.gainPct);
  const holdings = closed.map((t) => t.holdingBars);
  const countOf = (category: DailyExitSweepCategory) =>
    closed.filter((t) => t.category === category).length;
  let largest: DailyExitSweepTradeInternal | null = null;
  for (const trade of closed) {
    if (!largest || trade.grossPoints > largest.grossPoints) {
      largest = trade;
    }
  }
  const eras = DAILY_EXIT_SWEEP_ERAS.map((era) => {
    const inEra = closed.filter((t) => {
      const year = Number(t.exitDate.slice(0, 4));
      return year >= era.fromYear && year <= era.toYear;
    });
    return {
      label: era.label,
      fromYear: era.fromYear,
      toYear: era.toYear,
      trades: inEra.length,
      netPointsAfter4: inEra.reduce(
        (a, t) => a + t.grossPoints - DAILY_EXIT_SWEEP_COST_POINTS,
        0,
      ),
    };
  });
  const outsideEra = closed.filter((t) => {
    const year = Number(t.exitDate.slice(0, 4));
    return !DAILY_EXIT_SWEEP_ERAS.some(
      (era) => year >= era.fromYear && year <= era.toYear,
    );
  });
  const giveBackClosePoints = closed.map(
    (t) => t.highestClose - t.weightedExitPrice,
  );
  const giveBackHighPoints = closed.map(
    (t) => t.highestHigh - t.weightedExitPrice,
  );
  const lastBar = bars[bars.length - 1];
  let openAtEnd: DailyExitSweepOpenPosition | null = null;
  if (open && lastBar) {
    const remainingFraction = open.partialExitPrice === null ? 1 : 0.5;
    const realizedPartialPoints =
      open.partialExitPrice === null
        ? null
        : 0.5 * (open.partialExitPrice - open.entryPrice);
    const floatingPoints =
      remainingFraction * (lastBar.c - open.entryPrice);
    openAtEnd = {
      entryDate: open.entryDate,
      entryPrice: open.entryPrice,
      stopPrice: open.stopPrice,
      lastDate: dates[dates.length - 1] ?? "",
      lastClose: lastBar.c,
      remainingFraction,
      partialExitDate:
        open.partialExitIndex === null
          ? null
          : (dates[open.partialExitIndex] ?? null),
      partialExitPrice: open.partialExitPrice,
      realizedPartialPoints,
      floatingPoints,
      floatingPct: (floatingPoints / open.entryPrice) * 100,
      totalMarkToMarketPoints:
        (realizedPartialPoints ?? 0) + floatingPoints,
    };
  }
  return {
    key,
    label: def.label,
    isSplit: def.isSplit,
    firstExitLine: def.firstExitLine,
    secondExitLine: def.secondExitLine,
    trades: closed.length,
    winRate: predicateShare(gross, (v) => v > 0),
    winCount: gross.filter((v) => v > 0).length,
    lossCount: gross.filter((v) => v < 0).length,
    zeroCount: gross.filter((v) => v === 0).length,
    gainPct: {
      mean: mean(gains),
      median: percentileType7(sortedCopy(gains), 0.5),
    },
    points: {
      grossSum,
      netSumAfter4PointsCost:
        grossSum - DAILY_EXIT_SWEEP_COST_POINTS * closed.length,
      netSumAfter6PointsCost: def.isSplit
        ? grossSum - DAILY_EXIT_SWEEP_SPLIT_ALT_COST_POINTS * closed.length
        : null,
      grossMean,
      netMeanAfter4PointsCost:
        grossMean === null
          ? null
          : grossMean - DAILY_EXIT_SWEEP_COST_POINTS,
      netMeanAfter6PointsCost:
        def.isSplit && grossMean !== null
          ? grossMean - DAILY_EXIT_SWEEP_SPLIT_ALT_COST_POINTS
          : null,
    },
    maxDrawdownNetAfter4Points: maxDrawdownOf(
      gross.map((v) => v - DAILY_EXIT_SWEEP_COST_POINTS),
    ),
    holdingBars: {
      mean: mean(holdings),
      median: percentileType7(sortedCopy(holdings), 0.5),
    },
    exitReasons: {
      stopLoss: def.isSplit
        ? null
        : reasonShare(countOf("stopLoss"), closed.length),
      exitLine: def.isSplit
        ? null
        : reasonShare(countOf("exitLine"), closed.length),
      fullStopLoss: def.isSplit
        ? reasonShare(countOf("fullStopLoss"), closed.length)
        : null,
      partialThenStopLoss: def.isSplit
        ? reasonShare(countOf("partialThenStopLoss"), closed.length)
        : null,
      bothExitLine: def.isSplit
        ? reasonShare(countOf("bothExitLine"), closed.length)
        : null,
    },
    largestTrade: largest
      ? {
          grossPoints: largest.grossPoints,
          entryDate: largest.entryDate,
          exitDate: largest.exitDate,
          firstExitDate: largest.firstExitDate,
          entryPrice: largest.entryPrice,
          weightedExitPrice: largest.weightedExitPrice,
        }
      : null,
    netSumAfter4ExcludingLargestTrade:
      grossSum -
      (largest?.grossPoints ?? 0) -
      DAILY_EXIT_SWEEP_COST_POINTS * Math.max(closed.length - 1, 0),
    eras,
    outsideEraTrades: outsideEra.length,
    outsideEraNetPointsAfter4: outsideEra.reduce(
      (a, t) => a + t.grossPoints - DAILY_EXIT_SWEEP_COST_POINTS,
      0,
    ),
    giveBack: {
      byHighestClose: {
        meanPoints: mean(giveBackClosePoints),
        meanPct: mean(
          closed.map(
            (t, i) =>
              ((giveBackClosePoints[i] ?? 0) / t.entryPrice) * 100,
          ),
        ),
      },
      byHighestHigh: {
        meanPoints: mean(giveBackHighPoints),
        meanPct: mean(
          closed.map(
            (t, i) => ((giveBackHighPoints[i] ?? 0) / t.entryPrice) * 100,
          ),
        ),
      },
    },
    openAtEnd,
  };
}

/**
 * Daily exit-line sweep + split exits over a continuous daily
 * bar sequence ordered oldest to newest: seven true re-runs of
 * daily variant A with different exit rules, closed trades only.
 * Pure and read-only.
 */
export function computeDailyExitSweepStats(
  bars1d: CrossUpBar[],
): DailyExitSweepStats {
  const keys: DailyExitSweepKey[] = [
    "ma5",
    "ma10",
    "ma20",
    "maxma",
    "minma",
    "splitMa10Ma20",
    "splitMa10Minma",
  ];
  const variants = keys.map((key) => dailyExitSweepVariantStats(bars1d, key));
  const baselineVariant = variants.find((v) => v.key === "ma10");
  if (!baselineVariant) throw new Error("dailyExitSweep baseline missing");
  const closes = bars1d.map((b) => b.c);
  const dates = bars1d.map(dailyTradingDate);
  const lastIndex = bars1d.length - 1;
  const lastBar = bars1d[lastIndex];
  const lastMaxMa = maxMaSeries(closes)[lastIndex] ?? null;
  const latestBar = lastBar
    ? {
        date: dates[lastIndex] ?? "",
        o: lastBar.o,
        h: lastBar.h,
        l: lastBar.l,
        c: lastBar.c,
        ma5: movingAverageSeries(closes, 5)[lastIndex] ?? null,
        ma10: movingAverageSeries(closes, 10)[lastIndex] ?? null,
        ma20: movingAverageSeries(closes, 20)[lastIndex] ?? null,
        maxMa: lastMaxMa,
        minMa: minMaSeries(closes)[lastIndex] ?? null,
        closeMinusMaxMaPoints:
          lastMaxMa === null ? null : lastBar.c - lastMaxMa,
        closeMinusMaxMaPct:
          lastMaxMa === null
            ? null
            : (lastBar.c / lastMaxMa - 1) * 100,
      }
    : null;
  const strategy1d = computeStrategy1dMa10ExitStats(bars1d);
  const cutoffBars = bars1d.filter(
    (bar) => dailyTradingDate(bar) <= DAILY_EXIT_SWEEP_CUTOFF_DATE,
  );
  const cutoffDates = cutoffBars.map(dailyTradingDate);
  const cutoffVariant = dailyExitSweepVariantStats(cutoffBars, "ma10");
  const firstBar = bars1d[0];
  return {
    coverage: {
      barCount: bars1d.length,
      firstDate: dates[0] ?? null,
      lastDate: dates[lastIndex] ?? null,
      firstBar: firstBar ? barTime(firstBar) : null,
      lastBar: lastBar ? barTime(lastBar) : null,
    },
    costPointsPerTrade: DAILY_EXIT_SWEEP_COST_POINTS,
    splitAlternativeCostPointsPerTrade:
      DAILY_EXIT_SWEEP_SPLIT_ALT_COST_POINTS,
    latestBar,
    baseline: {
      key: "ma10",
      holding: baselineVariant.openAtEnd !== null,
      openAtEnd: baselineVariant.openAtEnd,
    },
    variants,
    reconciliation: {
      baselineTrades: baselineVariant.trades,
      baselineGrossPoints: baselineVariant.points.grossSum,
      baselineNetPointsAfter4:
        baselineVariant.points.netSumAfter4PointsCost,
      baselineOpenAtEndExcluded: baselineVariant.openAtEnd ? 1 : 0,
      strategy1dMa10ExitTrades: strategy1d.trades,
      strategy1dMa10ExitGrossPoints: strategy1d.points.grossSum,
      strategy1dMa10ExitNetPointsAfter4:
        strategy1d.points.netSumAfter4PointsCost,
      baselineMinusStrategy1dTrades:
        baselineVariant.trades - strategy1d.trades,
      baselineMinusStrategy1dNetPointsAfter4:
        baselineVariant.points.netSumAfter4PointsCost -
        strategy1d.points.netSumAfter4PointsCost,
      dataExtendsBeyond20261214:
        (dates[lastIndex] ?? "") > DAILY_EXIT_SWEEP_CUTOFF_DATE,
      through20261214: {
        cutoffDate: DAILY_EXIT_SWEEP_CUTOFF_DATE,
        barCount: cutoffBars.length,
        firstDate: cutoffDates[0] ?? null,
        lastDate: cutoffDates[cutoffDates.length - 1] ?? null,
        trades: cutoffVariant.trades,
        grossPoints: cutoffVariant.points.grossSum,
        netPointsAfter4: cutoffVariant.points.netSumAfter4PointsCost,
        openAtEndExcluded: cutoffVariant.openAtEnd ? 1 : 0,
        expectedTrades: DAILY_EXIT_SWEEP_EXPECTED_TRADES,
        expectedNetPointsAfter4Rounded:
          DAILY_EXIT_SWEEP_EXPECTED_NET_ROUNDED,
        matchesExpected:
          cutoffVariant.trades === DAILY_EXIT_SWEEP_EXPECTED_TRADES &&
          Math.round(cutoffVariant.points.netSumAfter4PointsCost) ===
            DAILY_EXIT_SWEEP_EXPECTED_NET_ROUNDED,
      },
    },
    notes: DAILY_EXIT_SWEEP_NOTES,
  };
}

const PREV_60M_LOWER_WICK_SUPPORT_NOTES =
  "prev60mLowerWickSupport 檢驗 5K 圖上投影的前一根 60K 下影線色帶是否為支撐，唯讀使用 bars_60m 與 bars_5m，不改 UI、策略或資料。重複時間戳處理：bars_60m 與 bars_5m 各自先依輸入序列（action 以 bucket key s 由舊到新）檢查完全相同的起始時間戳 ts，休市重複存入的夜盤複本會造成重複；統計時去重、保留第一根，coverage 回報原始根數、去重後根數、重複時間戳組數與多出根數（duplicateTimestampExtraCount）。去重後每根 60K 為一個 episode，前一根取去重後 bars_60m 序列緊鄰上一根（跨 session 亦取上一根，與介面色帶取法一致；唯介面未去重，複本附近的 episode 歸屬以本統計去重口徑為準）。下影線帶=[prevLow, min(prevOpen, prevClose)]，帶頂 bandTop=min(prevOpen, prevClose)，長度 L=bandTop-prevLow；L>0 才納入，L=0 計 zeroLengthWick 排除、L<0（異常前根）計 negativeLengthWick 排除，第一根無前一根計 noPrevious60m。觀察窗為去重後 bars_5m 起始時間落在 [當根60K起始, +60分鐘) 的 5K（日盤 08:45 起、夜盤 15:00 起跨午夜，皆以實際時間戳對齊），預期 12 根；windowBarCountDistribution 以 L>0 候選 episode（納入+0根排除）為分母回報 12根/少於12根/0根/多於12根與逐根數分布，0根計 zeroWindowBars 排除，少於12根但至少1根照實際根數分類。Session 切分沿用既有口徑：依 bar 起始時間 Asia/Taipei，日盤 08:45-13:40、夜盤 15:00-04:55 跨午夜同一盤（晚間與次日凌晨同一 session key）；同/跨 session 以去重後 prev 60K 與當根 60K 的 session key 是否相同判定（異常時段各自成 key，判為跨 session）。分類：觸及=觀察窗內第一根 5K low<=帶頂；(a) aNotTouched 未觸及（全程 low>帶頂，含跳空在帶上方）、(b) bTouchedHeld 觸及但守住（觸及後至區間結束無 5K low<prevLow，等於 prevLow 不算跌破）、(c) cBroken 跌破（有 5K low<prevLow，含觸及根本身）。另報第一根 5K open<prevLow 的跳空開在帶下方數與分類分布、觸及根序號（第1-12根，少於12根窗照實際序號）平均/中位數。可執行版僅觸及 episode 進場、進場=觸及那根 5K 收盤價（避免 lookahead）；觸及根已跌破（low<prevLow）仍照算並以 entryBarAlreadyBroken 標記分開彙總。出場版(1) version1WindowEndClose=觀察窗最後一根 5K 收盤（觸及根即最後一根時出場=進場）；版(2) version2Stop 盤中停損 prevLow，進場根之後才檢查，後續 5K low<prevLow 觸發以 prevLow 出場、該根 open<prevLow（跳空）以 open 出場，未觸發以觀察窗末收盤出場。每筆扣 4 點來回成本：淨點=出場-進場-4，淨%=淨點/進場價×100；兩版各報筆數、勝率（淨點>0，附勝場筆數）、平均/中位數淨點與淨%、平均毛點、總淨點、最大回撤（依 episode 時間序累積淨點曲線起點0，附高點/低點 episode 時間，高點為起點時 peakIsStart=true 且時間為 null）；版(2)另報停損出場占比與其中跳空 open 出場筆數。集中度 concentrationVersion2（版2）：最大單筆淨點（附 episode 時間）與前10筆合計占總淨點比例（總淨點為負時比例為負、讀絕對值，總淨點為0時 null）、去掉前10筆後總淨點與平均淨%。對照組 controlShiftedDownOneL：同一批納入 episode，帶整體下移一個 L（[prevLow-L, prevLow]，帶頂=prevLow、帶底=prevLow-L），觸及 low<=prevLow、守住=觸及後無 low<prevLow-L、跌破=有 low<prevLow-L，其餘分類與可執行版(1)/(2)（停損=prevLow-L）同法全套計算；comparison.mainMinusControl 給主帶減對照組的觸及率、守住率（觸及中守住占比）與版(1)/(2)平均淨%差（百分點）及版(2)平均淨點差，用以分辨影線支撐與跌到低點附近的自然反彈/均值回歸。分組（主帶）：L/prevClose×100 分 <0.1%、0.1-0.3%（含兩端）、>0.3%；年代依當根 60K 起始 Asia/Taipei 日曆年分 2011-2015/2016-2020/2021-2023/2024-2026（範圍外計 outsideEraEpisodes）；同/跨 session。每組報 episode 數、分類計數、觸及率、守住率、版(1)/(2)平均淨%（附觸及筆數）與版(2)總淨點。spotChecks 抽查 2026-12-14 10:45（預期帶 [36987, 37167]）與 12:45（預期帶 [37056, 37071]）兩 episode 的 prev 開/收/低、帶頂/帶底、觀察窗根數與 low 最小值及時間、分類、觸及時間與進場價、版(1)/(2)出場價與淨點。勾稽 reconciliation：去重後 bars_60m 根數=noPrevious60m+L<=0排除+zeroWindowBars+納入 episode，原始根數再加 duplicate60mRemoved；分類 a+b+c、對照組分類、各分組 episode 加總皆應等於納入總數。口徑注意：episodes 彼此不重疊（每根60K一個、持倉至多該60K區間內），但相鄰 episode 可連續進場，這是獨立 episode 統計而非單倉資金曲線，最大回撤亦為 episode 累積淨點曲線而非保證金帳戶回撤；連續合約換月串接不調整價差，跨 session/換月附近讀數含跳空成分。百分位（含中位數）type7。";

const PREV_WICK_COST_POINTS = 4;
const PREV_WICK_WINDOW_MS = 60 * 60000;

interface PrevWickEpisodeInternal {
  /** Index in the deduplicated 60m sequence. */
  index: number;
  bar: CrossUpBar;
  prev: CrossUpBar;
  bandTop: number;
  bandBottom: number;
  wickLength: number;
  window: CrossUpBar[];
  sameSession: boolean;
  year: number;
}

interface PrevWickTradeInternal {
  exitPrice: number;
  grossPoints: number;
  netPoints: number;
  netPct: number;
  stopExit: boolean;
  gapOpenExit: boolean;
}

interface PrevWickOutcomeInternal {
  episode: PrevWickEpisodeInternal;
  classification: Prev60mLowerWickClass;
  /** 0-based touch index inside the window; null when untouched. */
  touchIndex: number | null;
  entryPrice: number | null;
  entryBarAlreadyBroken: boolean;
  version1: PrevWickTradeInternal | null;
  version2: PrevWickTradeInternal | null;
}

/** Remove exact duplicate timestamps, keeping the first in sequence. */
function prevWickDedupeByTs(bars: CrossUpBar[]): {
  bars: CrossUpBar[];
  duplicateGroupCount: number;
  duplicateExtraCount: number;
} {
  const counts = new Map<number, number>();
  for (const bar of bars) counts.set(bar.ts, (counts.get(bar.ts) ?? 0) + 1);
  let duplicateGroupCount = 0;
  let duplicateExtraCount = 0;
  for (const count of counts.values()) {
    if (count > 1) {
      duplicateGroupCount++;
      duplicateExtraCount += count - 1;
    }
  }
  const seen = new Set<number>();
  const deduped: CrossUpBar[] = [];
  for (const bar of bars) {
    if (seen.has(bar.ts)) continue;
    seen.add(bar.ts);
    deduped.push(bar);
  }
  return { bars: deduped, duplicateGroupCount, duplicateExtraCount };
}

/** First index in a ts-sorted bar array with ts >= target. */
function prevWickLowerBoundTs(bars: CrossUpBar[], target: number): number {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if ((bars[mid]?.ts ?? Infinity) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Evaluate one episode against a band shifted down by
 * shift * L (shift 0 = main band, shift 1 = control band).
 */
function prevWickEvaluate(
  episode: PrevWickEpisodeInternal,
  shift: number,
): PrevWickOutcomeInternal {
  const bandTop = episode.bandTop - shift * episode.wickLength;
  const bandBottom = episode.bandBottom - shift * episode.wickLength;
  const window = episode.window;
  let touchIndex: number | null = null;
  for (let i = 0; i < window.length; i++) {
    if ((window[i]?.l ?? Infinity) <= bandTop) {
      touchIndex = i;
      break;
    }
  }
  if (touchIndex === null) {
    return {
      episode,
      classification: "aNotTouched",
      touchIndex: null,
      entryPrice: null,
      entryBarAlreadyBroken: false,
      version1: null,
      version2: null,
    };
  }
  const broken = window.some((bar) => bar.l < bandBottom);
  const entryBar = window[touchIndex];
  const entryPrice = entryBar?.c ?? 0;
  const lastBar = window[window.length - 1];
  const windowEndClose = lastBar?.c ?? entryPrice;
  const makeTrade = (
    exitPrice: number,
    stopExit: boolean,
    gapOpenExit: boolean,
  ): PrevWickTradeInternal => {
    const grossPoints = exitPrice - entryPrice;
    const netPoints = grossPoints - PREV_WICK_COST_POINTS;
    return {
      exitPrice,
      grossPoints,
      netPoints,
      netPct: entryPrice !== 0 ? (netPoints / entryPrice) * 100 : 0,
      stopExit,
      gapOpenExit,
    };
  };
  let version2 = makeTrade(windowEndClose, false, false);
  for (let i = touchIndex + 1; i < window.length; i++) {
    const bar = window[i];
    if (!bar) continue;
    if (bar.l < bandBottom) {
      const gapOpenExit = bar.o < bandBottom;
      version2 = makeTrade(gapOpenExit ? bar.o : bandBottom, true, gapOpenExit);
      break;
    }
  }
  return {
    episode,
    classification: broken ? "cBroken" : "bTouchedHeld",
    touchIndex,
    entryPrice,
    entryBarAlreadyBroken: (entryBar?.l ?? Infinity) < bandBottom,
    version1: makeTrade(windowEndClose, false, false),
    version2,
  };
}

function prevWickExecutableStats(
  outcomes: PrevWickOutcomeInternal[],
  version: 1 | 2,
): Prev60mLowerWickExecutableStats {
  const trades = outcomes
    .map((outcome) => ({
      outcome,
      trade: version === 1 ? outcome.version1 : outcome.version2,
    }))
    .filter(
      (entry): entry is { outcome: PrevWickOutcomeInternal; trade: PrevWickTradeInternal } =>
        entry.trade !== null,
    );
  const netPoints = trades.map((entry) => entry.trade.netPoints);
  const netPcts = trades.map((entry) => entry.trade.netPct);
  const grossPoints = trades.map((entry) => entry.trade.grossPoints);
  // Cumulative net-points curve in episode order, starting at 0.
  let cumulative = 0;
  let peak = 0;
  let peakTime: BarTime | null = null;
  let peakIsStart = true;
  let maxDrawdown = 0;
  let drawdownPeak = 0;
  let drawdownPeakTime: BarTime | null = null;
  let drawdownPeakIsStart = true;
  let troughTime: BarTime | null = null;
  let troughCumulative: number | null = null;
  for (const entry of trades) {
    cumulative += entry.trade.netPoints;
    if (cumulative > peak) {
      peak = cumulative;
      peakTime = barTime(entry.outcome.episode.bar);
      peakIsStart = false;
    }
    if (peak - cumulative > maxDrawdown) {
      maxDrawdown = peak - cumulative;
      drawdownPeak = peak;
      drawdownPeakTime = peakTime;
      drawdownPeakIsStart = peakIsStart;
      troughTime = barTime(entry.outcome.episode.bar);
      troughCumulative = cumulative;
    }
  }
  const stopTrades = trades.filter((entry) => entry.trade.stopExit);
  return {
    trades: trades.length,
    winCount: netPoints.filter((v) => v > 0).length,
    lossCount: netPoints.filter((v) => v < 0).length,
    zeroCount: netPoints.filter((v) => v === 0).length,
    winRate: predicateShare(netPoints, (v) => v > 0),
    grossPoints: {
      mean: mean(grossPoints),
      total: grossPoints.reduce((a, b) => a + b, 0),
    },
    netPoints: {
      mean: mean(netPoints),
      median: percentileType7(sortedCopy(netPoints), 0.5),
      total: netPoints.reduce((a, b) => a + b, 0),
    },
    netPct: {
      mean: mean(netPcts),
      median: percentileType7(sortedCopy(netPcts), 0.5),
      totalPctPoints: netPcts.reduce((a, b) => a + b, 0),
    },
    maxDrawdown: {
      points: trades.length > 0 ? maxDrawdown : null,
      peakEpisodeTime: maxDrawdown > 0 ? drawdownPeakTime : null,
      peakIsStart: maxDrawdown > 0 ? drawdownPeakIsStart : false,
      peakCumulativeNetPoints: maxDrawdown > 0 ? drawdownPeak : null,
      troughEpisodeTime: maxDrawdown > 0 ? troughTime : null,
      troughCumulativeNetPoints: maxDrawdown > 0 ? troughCumulative : null,
    },
    stopExit:
      version === 2
        ? {
            count: stopTrades.length,
            shareOfTrades: reasonShare(stopTrades.length, trades.length),
            gapOpenExitCount: stopTrades.filter(
              (entry) => entry.trade.gapOpenExit,
            ).length,
          }
        : null,
  };
}

function prevWickEntrySubset(
  outcomes: PrevWickOutcomeInternal[],
  alreadyBroken: boolean,
  touchedCount: number,
): Prev60mLowerWickEntrySubsetStats {
  const subset = outcomes.filter(
    (outcome) =>
      outcome.version2 !== null &&
      outcome.entryBarAlreadyBroken === alreadyBroken,
  );
  return {
    trades: subset.length,
    shareOfTouched: reasonShare(subset.length, touchedCount),
    version2MeanNetPct: mean(
      subset.map((outcome) => outcome.version2?.netPct ?? 0),
    ),
    version2TotalNetPoints: subset.reduce(
      (a, outcome) => a + (outcome.version2?.netPoints ?? 0),
      0,
    ),
  };
}

function prevWickBandStats(
  outcomes: PrevWickOutcomeInternal[],
  bandDefinition: string,
  shift: number,
): Prev60mLowerWickBandStats {
  const episodes = outcomes.length;
  const countOf = (kind: Prev60mLowerWickClass) =>
    outcomes.filter((outcome) => outcome.classification === kind).length;
  const aCount = countOf("aNotTouched");
  const bCount = countOf("bTouchedHeld");
  const cCount = countOf("cBroken");
  const touchedCount = bCount + cCount;
  const gapOutcomes = outcomes.filter((outcome) => {
    const bandBottom =
      outcome.episode.bandBottom - shift * outcome.episode.wickLength;
    const first = outcome.episode.window[0];
    return first !== undefined && first.o < bandBottom;
  });
  const ordinals = outcomes
    .filter((outcome) => outcome.touchIndex !== null)
    .map((outcome) => (outcome.touchIndex ?? 0) + 1);
  const version2 = prevWickExecutableStats(outcomes, 2);
  const ranked = outcomes
    .filter((outcome) => outcome.version2 !== null)
    .sort(
      (x, y) => (y.version2?.netPoints ?? 0) - (x.version2?.netPoints ?? 0),
    );
  const top10 = ranked.slice(0, 10);
  const exTop10 = ranked.slice(10);
  const top10NetPoints = top10.reduce(
    (a, outcome) => a + (outcome.version2?.netPoints ?? 0),
    0,
  );
  const totalNetPoints = version2.netPoints.total;
  const shareOfTotal = (value: number): number | null =>
    totalNetPoints !== 0 ? (value / totalNetPoints) * 100 : null;
  const largest = ranked[0];
  return {
    bandDefinition,
    episodes,
    classification: {
      aNotTouched: reasonShare(aCount, episodes),
      bTouchedHeld: reasonShare(bCount, episodes),
      cBroken: reasonShare(cCount, episodes),
    },
    touchedCount,
    touchRate: reasonShare(touchedCount, episodes),
    holdRate: reasonShare(bCount, touchedCount),
    gapOpenBelowBandBottom: {
      count: gapOutcomes.length,
      shareOfEpisodes: reasonShare(gapOutcomes.length, episodes),
      classification: {
        aNotTouched: gapOutcomes.filter(
          (outcome) => outcome.classification === "aNotTouched",
        ).length,
        bTouchedHeld: gapOutcomes.filter(
          (outcome) => outcome.classification === "bTouchedHeld",
        ).length,
        cBroken: gapOutcomes.filter(
          (outcome) => outcome.classification === "cBroken",
        ).length,
      },
    },
    touchBarOrdinal: {
      count: ordinals.length,
      mean: mean(ordinals),
      median: percentileType7(sortedCopy(ordinals), 0.5),
      min: ordinals.length > 0 ? Math.min(...ordinals) : null,
      max: ordinals.length > 0 ? Math.max(...ordinals) : null,
    },
    executable: {
      version1WindowEndClose: prevWickExecutableStats(outcomes, 1),
      version2Stop: version2,
      entryBarAlreadyBroken: prevWickEntrySubset(outcomes, true, touchedCount),
      entryBarNotBroken: prevWickEntrySubset(outcomes, false, touchedCount),
    },
    concentrationVersion2: {
      largestNetPoints: largest?.version2?.netPoints ?? null,
      largestEpisodeTime: largest ? barTime(largest.episode.bar) : null,
      largestShareOfTotalNetPct:
        largest?.version2 != null
          ? shareOfTotal(largest.version2.netPoints)
          : null,
      top10NetPoints,
      top10ShareOfTotalNetPct: shareOfTotal(top10NetPoints),
      exTop10Trades: exTop10.length,
      exTop10TotalNetPoints: exTop10.reduce(
        (a, outcome) => a + (outcome.version2?.netPoints ?? 0),
        0,
      ),
      exTop10MeanNetPct: mean(
        exTop10.map((outcome) => outcome.version2?.netPct ?? 0),
      ),
    },
  };
}

function prevWickGroupStats(
  key: string,
  label: string,
  definition: string,
  outcomes: PrevWickOutcomeInternal[],
): Prev60mLowerWickGroupStats {
  const countOf = (kind: Prev60mLowerWickClass) =>
    outcomes.filter((outcome) => outcome.classification === kind).length;
  const aCount = countOf("aNotTouched");
  const bCount = countOf("bTouchedHeld");
  const cCount = countOf("cBroken");
  const touched = outcomes.filter((outcome) => outcome.version2 !== null);
  return {
    key,
    label,
    definition,
    episodes: outcomes.length,
    classification: {
      aNotTouched: aCount,
      bTouchedHeld: bCount,
      cBroken: cCount,
    },
    touchedCount: touched.length,
    touchRate: reasonShare(touched.length, outcomes.length),
    holdRate: reasonShare(bCount, touched.length),
    version1MeanNetPct: mean(
      touched.map((outcome) => outcome.version1?.netPct ?? 0),
    ),
    version2MeanNetPct: mean(
      touched.map((outcome) => outcome.version2?.netPct ?? 0),
    ),
    version2TotalNetPoints: touched.reduce(
      (a, outcome) => a + (outcome.version2?.netPoints ?? 0),
      0,
    ),
  };
}

/**
 * Previous-60m lower-wick support test over a 60m bar sequence
 * (episodes) observed on the 5m sequence, both ordered oldest
 * to newest as stored (bucket key s order). Exact duplicate
 * timestamps are removed keeping the first bar. Pure and
 * read-only; see the module header for the exact caliber.
 */
export function computePrev60mLowerWickSupportStats(
  bars60m: CrossUpBar[],
  bars5m: CrossUpBar[],
): Prev60mLowerWickSupportStats {
  const dedup60 = prevWickDedupeByTs(bars60m);
  const dedup5 = prevWickDedupeByTs(bars5m);
  const sorted5 = [...dedup5.bars].sort((a, b) => a.ts - b.ts);
  const windowFor = (startTs: number): CrossUpBar[] => {
    const lo = prevWickLowerBoundTs(sorted5, startTs);
    const hi = prevWickLowerBoundTs(sorted5, startTs + PREV_WICK_WINDOW_MS);
    return sorted5.slice(lo, hi);
  };

  let noPrevious60m = 0;
  let zeroLengthWick = 0;
  let negativeLengthWick = 0;
  let zeroWindowBars = 0;
  const episodes: PrevWickEpisodeInternal[] = [];
  const windowCounts: number[] = [];
  for (let i = 0; i < dedup60.bars.length; i++) {
    const bar = dedup60.bars[i];
    if (!bar) continue;
    if (i === 0) {
      noPrevious60m++;
      continue;
    }
    const prev = dedup60.bars[i - 1];
    if (!prev) continue;
    const bandTop = Math.min(prev.o, prev.c);
    const wickLength = bandTop - prev.l;
    if (wickLength === 0) {
      zeroLengthWick++;
      continue;
    }
    if (wickLength < 0) {
      negativeLengthWick++;
      continue;
    }
    const window = windowFor(bar.ts);
    windowCounts.push(window.length);
    if (window.length === 0) {
      zeroWindowBars++;
      continue;
    }
    episodes.push({
      index: i,
      bar,
      prev,
      bandTop,
      bandBottom: prev.l,
      wickLength,
      window,
      sameSession: sessionKeyOf(prev.ts).key === sessionKeyOf(bar.ts).key,
      year: Number(taipeiDateAndMinute(bar.ts).date.slice(0, 4)),
    });
  }

  const mainOutcomes = episodes.map((episode) => prevWickEvaluate(episode, 0));
  const controlOutcomes = episodes.map((episode) =>
    prevWickEvaluate(episode, 1),
  );
  const main = prevWickBandStats(
    mainOutcomes,
    "主帶：前一根60K下影線 [prevLow, min(prevOpen, prevClose)]",
    0,
  );
  const control = prevWickBandStats(
    controlOutcomes,
    "對照組：主帶整體下移一個 L，[prevLow-L, prevLow]",
    1,
  );
  const meanDiff = (a: number | null, b: number | null): number | null =>
    a === null || b === null ? null : a - b;

  const wickPctOf = (outcome: PrevWickOutcomeInternal): number =>
    outcome.episode.prev.c !== 0
      ? (outcome.episode.wickLength / outcome.episode.prev.c) * 100
      : 0;
  const wickLengthPct = [
    prevWickGroupStats(
      "lt0_1pct",
      "L<0.1%",
      "L/prevClose×100 < 0.1%",
      mainOutcomes.filter((outcome) => wickPctOf(outcome) < 0.1),
    ),
    prevWickGroupStats(
      "0_1to0_3pct",
      "L 0.1-0.3%",
      "0.1% <= L/prevClose×100 <= 0.3%",
      mainOutcomes.filter((outcome) => {
        const pct = wickPctOf(outcome);
        return pct >= 0.1 && pct <= 0.3;
      }),
    ),
    prevWickGroupStats(
      "gt0_3pct",
      "L>0.3%",
      "L/prevClose×100 > 0.3%",
      mainOutcomes.filter((outcome) => wickPctOf(outcome) > 0.3),
    ),
  ];
  const eraDefs = [
    { key: "2011-2015", fromYear: 2011, toYear: 2015 },
    { key: "2016-2020", fromYear: 2016, toYear: 2020 },
    { key: "2021-2023", fromYear: 2021, toYear: 2023 },
    { key: "2024-2026", fromYear: 2024, toYear: 2026 },
  ];
  const eras = eraDefs.map((era) =>
    prevWickGroupStats(
      era.key,
      era.key,
      `當根60K起始 Asia/Taipei 日曆年 ${era.fromYear}-${era.toYear}`,
      mainOutcomes.filter(
        (outcome) =>
          outcome.episode.year >= era.fromYear &&
          outcome.episode.year <= era.toYear,
      ),
    ),
  );
  const outsideEraEpisodes = mainOutcomes.filter(
    (outcome) =>
      !eraDefs.some(
        (era) =>
          outcome.episode.year >= era.fromYear &&
          outcome.episode.year <= era.toYear,
      ),
  ).length;
  const sessionRelation = [
    prevWickGroupStats(
      "sameSession",
      "同 session",
      "prev 60K 與當根 60K 的 session key 相同",
      mainOutcomes.filter((outcome) => outcome.episode.sameSession),
    ),
    prevWickGroupStats(
      "crossSession",
      "跨 session",
      "prev 60K 與當根 60K 的 session key 不同",
      mainOutcomes.filter((outcome) => !outcome.episode.sameSession),
    ),
  ];

  const spotCheckDefs = [
    {
      label: "2026-12-14 10:45 Asia/Taipei",
      ts: Date.UTC(2026, 11, 14, 10, 45) - TAIPEI_OFFSET_MS,
      expectedBandBottom: 36987,
      expectedBandTop: 37167,
    },
    {
      label: "2026-12-14 12:45 Asia/Taipei",
      ts: Date.UTC(2026, 11, 14, 12, 45) - TAIPEI_OFFSET_MS,
      expectedBandBottom: 37056,
      expectedBandTop: 37071,
    },
  ];
  const outcomeByIndex = new Map(
    mainOutcomes.map((outcome) => [outcome.episode.index, outcome]),
  );
  const spotChecks: Prev60mLowerWickSpotCheck[] = spotCheckDefs.map((def) => {
    const index = dedup60.bars.findIndex((bar) => bar.ts === def.ts);
    const bar = index >= 0 ? dedup60.bars[index] : undefined;
    const prev = index > 0 ? dedup60.bars[index - 1] : undefined;
    const bandTop = prev ? Math.min(prev.o, prev.c) : null;
    const bandBottom = prev ? prev.l : null;
    const wickLength =
      bandTop !== null && bandBottom !== null ? bandTop - bandBottom : null;
    const window = bar ? windowFor(bar.ts) : [];
    let windowMinLow: number | null = null;
    let windowMinLowTime: BarTime | null = null;
    for (const windowBar of window) {
      if (windowMinLow === null || windowBar.l < windowMinLow) {
        windowMinLow = windowBar.l;
        windowMinLowTime = barTime(windowBar);
      }
    }
    const outcome = index >= 0 ? outcomeByIndex.get(index) : undefined;
    const exclusionReason = !bar
      ? "episode 60K 不在資料中"
      : !prev
        ? "無前一根 60K"
        : wickLength !== null && wickLength <= 0
          ? "下影線長度 L<=0"
          : window.length === 0
            ? "觀察窗 0 根 5K"
            : null;
    const touchBar =
      outcome && outcome.touchIndex !== null
        ? outcome.episode.window[outcome.touchIndex]
        : undefined;
    return {
      requestedTime: def.label,
      expectedBandBottom: def.expectedBandBottom,
      expectedBandTop: def.expectedBandTop,
      found: bar !== undefined,
      included: outcome !== undefined,
      exclusionReason,
      episodeTime: bar ? barTime(bar) : null,
      prev60mTime: prev ? barTime(prev) : null,
      prevOpen: prev?.o ?? null,
      prevClose: prev?.c ?? null,
      prevLow: prev?.l ?? null,
      bandBottom,
      bandTop,
      wickLength,
      matchesExpectedBand:
        bandBottom === def.expectedBandBottom &&
        bandTop === def.expectedBandTop,
      windowBarCount: bar ? window.length : null,
      windowMinLow,
      windowMinLowTime,
      classification: outcome?.classification ?? null,
      touchBarTime: touchBar ? barTime(touchBar) : null,
      touchBarOrdinal:
        outcome && outcome.touchIndex !== null ? outcome.touchIndex + 1 : null,
      entryPrice: outcome?.entryPrice ?? null,
      entryBarAlreadyBroken: outcome ? outcome.entryBarAlreadyBroken : null,
      version1ExitPrice: outcome?.version1?.exitPrice ?? null,
      version1NetPoints: outcome?.version1?.netPoints ?? null,
      version2ExitPrice: outcome?.version2?.exitPrice ?? null,
      version2NetPoints: outcome?.version2?.netPoints ?? null,
      version2StopExit: outcome?.version2 ? outcome.version2.stopExit : null,
      version2GapOpenExit: outcome?.version2
        ? outcome.version2.gapOpenExit
        : null,
    };
  });

  const byCountMap = new Map<number, number>();
  for (const count of windowCounts) {
    byCountMap.set(count, (byCountMap.get(count) ?? 0) + 1);
  }
  const includedEpisodes = episodes.length;
  const zeroOrNegativeLengthWick = zeroLengthWick + negativeLengthWick;
  const deduplicatedEquationSum =
    noPrevious60m + zeroOrNegativeLengthWick + zeroWindowBars + includedEpisodes;
  const classificationTotal =
    main.classification.aNotTouched.count +
    main.classification.bTouchedHeld.count +
    main.classification.cBroken.count;
  const controlClassificationTotal =
    control.classification.aNotTouched.count +
    control.classification.bTouchedHeld.count +
    control.classification.cBroken.count;
  const wickLengthGroupTotal = wickLengthPct.reduce(
    (a, group) => a + group.episodes,
    0,
  );
  const eraGroupTotal = eras.reduce((a, group) => a + group.episodes, 0);
  const sessionGroupTotal = sessionRelation.reduce(
    (a, group) => a + group.episodes,
    0,
  );
  const windowDistributionTotal = windowCounts.length;
  const coverageOf = (
    raw: CrossUpBar[],
    dedup: ReturnType<typeof prevWickDedupeByTs>,
  ) => ({
    rawBarCount: raw.length,
    deduplicatedBarCount: dedup.bars.length,
    duplicateTimestampGroupCount: dedup.duplicateGroupCount,
    duplicateTimestampExtraCount: dedup.duplicateExtraCount,
    firstBar: raw[0] ? barTime(raw[0]) : null,
    lastBar: raw[raw.length - 1] ? barTime(raw[raw.length - 1] as CrossUpBar) : null,
  });

  return {
    coverage: {
      bars60m: coverageOf(bars60m, dedup60),
      bars5m: coverageOf(bars5m, dedup5),
    },
    costPointsPerTrade: PREV_WICK_COST_POINTS,
    exclusions: {
      duplicate60mRemoved: dedup60.duplicateExtraCount,
      noPrevious60m,
      zeroLengthWick,
      negativeLengthWick,
      zeroWindowBars,
      includedEpisodes,
    },
    windowBarCountDistribution: {
      candidateEpisodes: windowCounts.length,
      exactly12: windowCounts.filter((count) => count === 12).length,
      fewerThan12: windowCounts.filter((count) => count > 0 && count < 12)
        .length,
      zero: windowCounts.filter((count) => count === 0).length,
      moreThan12: windowCounts.filter((count) => count > 12).length,
      min: windowCounts.length > 0 ? Math.min(...windowCounts) : null,
      max: windowCounts.length > 0 ? Math.max(...windowCounts) : null,
      byCount: [...byCountMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([windowBars, count]) => ({ windowBars, count })),
    },
    main,
    controlShiftedDownOneL: control,
    comparison: {
      mainMinusControl: {
        touchRatePctPoints:
          main.touchRate.sharePct - control.touchRate.sharePct,
        holdRatePctPoints: main.holdRate.sharePct - control.holdRate.sharePct,
        version1MeanNetPctPoints: meanDiff(
          main.executable.version1WindowEndClose.netPct.mean,
          control.executable.version1WindowEndClose.netPct.mean,
        ),
        version2MeanNetPctPoints: meanDiff(
          main.executable.version2Stop.netPct.mean,
          control.executable.version2Stop.netPct.mean,
        ),
        version2MeanNetPoints: meanDiff(
          main.executable.version2Stop.netPoints.mean,
          control.executable.version2Stop.netPoints.mean,
        ),
      },
    },
    groups: {
      wickLengthPct,
      eras,
      outsideEraEpisodes,
      sessionRelation,
    },
    spotChecks,
    reconciliation: {
      rawBars60m: bars60m.length,
      duplicate60mRemoved: dedup60.duplicateExtraCount,
      deduplicatedBars60m: dedup60.bars.length,
      noPrevious60m,
      zeroOrNegativeLengthWick,
      zeroWindowBars,
      includedEpisodes,
      deduplicatedEquationSum,
      deduplicatedMatches:
        deduplicatedEquationSum === dedup60.bars.length,
      rawEquationSum: dedup60.duplicateExtraCount + deduplicatedEquationSum,
      rawMatches:
        dedup60.duplicateExtraCount + deduplicatedEquationSum ===
        bars60m.length,
      classificationTotal,
      classificationMatchesIncluded: classificationTotal === includedEpisodes,
      controlClassificationTotal,
      controlClassificationMatchesIncluded:
        controlClassificationTotal === includedEpisodes,
      wickLengthGroupTotal,
      wickLengthGroupsMatchIncluded:
        wickLengthGroupTotal === includedEpisodes,
      eraGroupTotal,
      eraPlusOutsideMatchesIncluded:
        eraGroupTotal + outsideEraEpisodes === includedEpisodes,
      sessionGroupTotal,
      sessionGroupsMatchIncluded: sessionGroupTotal === includedEpisodes,
      windowDistributionTotal,
      windowDistributionMatchesCandidates:
        windowDistributionTotal === includedEpisodes + zeroWindowBars,
    },
    notes: PREV_60M_LOWER_WICK_SUPPORT_NOTES,
  };
}

const STRATEGY_60M_CLOSE_STOP_NOTES =
  "strategy60mMa10ExitCloseStop 為 60 分 K 策略收盤確認停損變體，全期 bars_60m 連續序列計算：MAXMA=max(MA5,MA10,MA20)、MINMA=min(MA5,MA10,MA20)，MA 用 60K 收盤價、每根用含當根收盤的當根值、暖身 20 根、MA 跨交易日/跨日夜盤不重置；session 切分與 duration60m 完全相同。進場：60K 上穿訊號 K 收盤進場（close_i>MAXMA_i 且 close_{i-1}<MAXMA_{i-1}，皆嚴格，且 i-1 與 i 同一 session，session 首根不算訊號）。每版獨立模擬、同時最多一筆持倉：持倉期間的上穿訊號不重複進場，出場後須等之後新的上穿訊號才再進場（出場那根即使收盤構成上穿訊號也不在同根再進場，最早下一根）。持倉可跨日夜盤與交易日，不強制盤尾出場。停損改收盤確認（固定不移動，進場下一根起逐根看收盤）：版B2（主）停損價=進場那根的 MAXMA、版A2（對照）停損價=進場那根的 MINMA；收盤<停損價（嚴格，等於不算）才觸發，出場價=該根收盤，盤中低點觸及停損但收盤拉回停損價之上不觸發。停利出場兩版共通：進場後第一根收盤<該根 MA10（嚴格）以該根收盤出場；停損與 MA10 先到先出，同根兩者都成立時歸類為停損出場（exitReasons.stopLoss）。資料結尾仍持倉者以最後一根收盤結算（exitReasons.endOfData，計入交易統計，openAtEndCount 為其筆數；進場即最後一根時持有 0 根、漲幅 0%）。漲幅%=(出場價/進場價-1)*100 毛報酬；netMeanAfterCostPct/netSumAfterCostPctPoints 為每筆扣 0.03% 來回成本後平均與總和（百分點）。持有根數=出場根索引-進場根索引。勝率 winRate 為漲幅>0 占比（lossCount/zeroCount 為漲幅<0/=0 筆數）；平均獲利筆 meanWinPct 只平均漲幅>0 的交易、平均虧損筆 meanLossPct 只平均漲幅<0 的交易；累計漲幅最大回撤 maxDrawdownPctPoints 為依交易順序逐筆累加漲幅%（百分點，起點 0）的最大峰谷回落。停損距離% stopDistancePct=(進場價-停損價)/進場價*100。百分位（含中位數）type7；winRate 與出場原因占比分母為該版交易筆數。coverage 為模擬覆蓋的 60K 根數與起訖時間。與 strategy60mMa10Exit 版A/B 的差別僅在停損判定方式（盤中 low<=停損以 min(停損,open) 出場 vs 收盤<停損以收盤出場），進場與 MA10 出場口徑完全相同。";

/**
 * Close-confirmed-stop variants B2 (entry MAXMA) / A2 (entry
 * MINMA) over a continuous 60m bar sequence ordered oldest to
 * newest. Pure and read-only.
 */
export function computeStrategy60mMa10ExitCloseStopStats(
  bars60m: CrossUpBar[],
): Strategy60mMa10ExitCloseStopStats {
  const closes = bars60m.map((b) => b.c);
  const maxMa = maxMaSeries(closes);
  const minMa = minMaSeries(closes);
  const ma10 = ma10Series(closes);
  const assignment = assignSessions(bars60m, false);
  const variantDefs: {
    variant: "B2" | "A2";
    label: string;
    stopBasis: Strategy60mMa10ExitVariantStats["stopBasis"];
  }[] = [
    { variant: "B2", label: "版B2 收盤確認停損=進場根MAXMA", stopBasis: "entryMaxMa" },
    { variant: "A2", label: "版A2 收盤確認停損=進場根MINMA", stopBasis: "entryMinMa" },
  ];
  const firstBar = bars60m[0];
  const lastBar = bars60m[bars60m.length - 1];
  return {
    coverage: {
      barCount: bars60m.length,
      firstBar: firstBar ? barTime(firstBar) : null,
      lastBar: lastBar ? barTime(lastBar) : null,
    },
    costPct: STRATEGY_60M_COST_PCT,
    variants: variantDefs.map(({ variant, label, stopBasis }) =>
      strategy60mVariantStats(
        variant,
        label,
        stopBasis,
        simulateStrategy60mMa10Exit(
          bars60m,
          maxMa,
          minMa,
          ma10,
          assignment.ids,
          stopBasis,
          "close",
        ),
      ),
    ),
    notes: STRATEGY_60M_CLOSE_STOP_NOTES,
  };
}

const STRATEGY_60M_VARIANTS_NOTES =
  "strategy60mMa10ExitVariants 為版A（60K 上穿 MAXMA 收盤進場、進場根 MINMA 盤中低點停損、收盤跌破 MA10 出場）的真重跑對照：三個變體各自改規則後從頭重新模擬（不是把版A交易事後拆分或過濾），baselineA 為規則不變的同一套重跑、供並列對照且須與 strategy60mMa10Exit 版A 完全勾稽（見 reconciliation.baselineMatchesExistingVariantA）。共通口徑與版A一致：全期 bars_60m 連續序列，MAXMA=max(MA5,MA10,MA20)、MINMA=min(MA5,MA10,MA20)，MA 用 60K 收盤、每根用含當根收盤的當根值、暖身 20 根、跨日/跨盤不重置；session 切分與 duration60m 相同（日盤 08:45-13:40、夜盤 15:00-04:55 跨午夜同一盤、異常時段 bar 自成 session、休市重複夜盤複本各自為獨立 session 實例，盤尾指該 session 實例在序列中的最後一根）。進場訊號：close_i>MAXMA_i 且 close_{i-1}<MAXMA_{i-1}（皆嚴格）且 i-1 與 i 同一 session，訊號 K 收盤進場；同時最多一筆持倉、持倉期間不重複進場、出場那根不重進（最早下一根新訊號）。停損價=進場根 MINMA 固定不移動，進場下一根起逐根 low<=停損價觸發、出場價=min(停損價,open)（跳空跌破用 open），同根停損優先於 MA10；停利=進場後第一根收盤<該根 MA10（嚴格）以該根收盤出場。漲幅%=(出場價/進場價-1)*100 毛報酬，netMeanAfterCostPct/netSumAfterCostPctPoints 為每筆扣 0.03% 來回成本後平均與總和（百分點）；持有根數=出場根索引-進場根索引；勝率 winRate 為漲幅>0 占比（winCount/lossCount/zeroCount 為漲幅>0/<0/=0 筆數）；平均獲利筆 meanWinPct 只平均漲幅>0、平均虧損筆 meanLossPct 只平均漲幅<0；maxDrawdownPctPoints 為依交易順序逐筆累加漲幅%（百分點、起點 0）的最大峰谷回落；百分位（含中位數）type7；出場原因與進場盤別占比分母為該版交易筆數。變體1 nightOnly（夜盤進場版）：只接受訊號 K 位於夜盤 session 的訊號；空手時遇到的日盤訊號忽略並計入 ignoredDaySignals，被忽略的日盤訊號不佔用持倉狀態、不影響後續夜盤訊號接受；持倉可跨 session、不強制盤尾出場（訊號在夜盤最後一根亦可進場），其餘同版A。變體2 sessionEndExit（盤尾強制出場版）：進場不限盤別；持倉所屬 session 指進場訊號 K 所在的 session 實例，若到該 session 最後一根仍未出場，於該根收盤強制出場（exitReasons.sessionEnd）、不跨盤持有；同根判定優先序為先盤中停損、再 MA10 收盤、最後才盤尾強制，價格同為收盤時出場原因依此優先序歸類（盤尾根收盤跌破 MA10 計 ma10Exit 而非 sessionEnd、盤尾根低點觸及停損計 stopLoss）。訊號 K 本身是 session 最後一根時不進場（無持有期），skippedLastBarSignals 只計空手時遇到的最後一根訊號；持倉中遇到的訊號本來就不進場、不計入跳過數，另以 lastBarSignalsWhileHolding（及 daySignalsWhileHolding）單獨報告。變體3 nightOnlySessionEnd（合併版）：只接受夜盤訊號、訊號在夜盤最後一根跳過（skippedLastBarSignals 同上只計空手）、持倉在進場夜盤最後一根收盤強制出場（優先序同變體2）；空手時的日盤訊號（含日盤最後一根訊號）計入 ignoredDaySignals 而非 skippedLastBarSignals，夜盤限制先判定。資料結尾仍持倉：baselineA 與 nightOnly 以最後一根收盤結算（exitReasons.endOfData、openAtEndCount 標明，進場即最後一根時持有 0 根、漲幅 0%）；盤尾強制兩版持倉必在進場 session 最後一根前出場，若該根同時是資料最後一根且未觸發停損/MA10，歸類 sessionEnd（價格同為最後一根收盤），故原則上無 endOfData。跳空穿停損 gapThroughStop：停損出場中出場價<停損價者（等價於出場根 open<停損價），報筆數、占停損出場占比 shareOfStopLoss、占全部交易占比、平均與合計漲幅。進場盤別 entrySession 依進場訊號 K 的 session 實例種類（異常時段每根自成 session、訊號需與前一根同 session，故 anomaly 理論上為 0）。每版 reconciliation 逐項驗證出場原因加總、勝+負+零、毛總和≈毛平均×筆數、扣成本總和=毛總和-0.03×筆數、進場盤別加總皆等於交易筆數（浮點容差 1e-9）。coverage 為模擬覆蓋的 60K 根數與起訖時間。";

interface Strategy60mVariantTrade {
  gainPct: number;
  holdingBars: number;
  reason: Strategy60mVariantExitReason;
  stopDistancePct: number;
  entryIndex: number;
  exitIndex: number;
  entryPrice: number;
  exitPrice: number;
  stopPrice: number;
  entrySessionKind: SessionKind;
}

interface Strategy60mVariantSimulation {
  trades: Strategy60mVariantTrade[];
  skippedLastBarSignals: number;
  ignoredDaySignals: number;
  daySignalsWhileHolding: number;
  lastBarSignalsWhileHolding: number;
}

/**
 * Re-simulate variant A from scratch under the night-only and/or
 * session-end-exit rule changes. With both flags false this is
 * exactly variant A. See the module header for the caliber,
 * including the flat-only skipped/ignored signal counts and the
 * stop > MA10 > session-end same-bar exit priority.
 */
function simulateStrategy60mVariantA(
  bars: CrossUpBar[],
  maxMa: (number | null)[],
  minMa: (number | null)[],
  ma10: (number | null)[],
  assignment: SessionAssignment,
  options: { nightOnly: boolean; sessionEndExit: boolean },
): Strategy60mVariantSimulation {
  const sessionIds = assignment.ids;
  const n = bars.length;
  // Last bar of its session instance in sequence order (the
  // data's last bar is its session's last bar by definition).
  const isLastBar = bars.map(
    (_, i) => i === n - 1 || sessionIds[i] !== sessionIds[i + 1],
  );
  const trades: Strategy60mVariantTrade[] = [];
  let skippedLastBarSignals = 0;
  let ignoredDaySignals = 0;
  let daySignalsWhileHolding = 0;
  let lastBarSignalsWhileHolding = 0;
  let position: {
    entryIndex: number;
    entryPrice: number;
    stopPrice: number;
    stopDistancePct: number;
    entrySessionId: number;
    entrySessionKind: SessionKind;
  } | null = null;
  const closeTrade = (
    exitIndex: number,
    exitPrice: number,
    reason: Strategy60mVariantExitReason,
  ) => {
    if (!position) return;
    trades.push({
      gainPct: (exitPrice / position.entryPrice - 1) * 100,
      holdingBars: exitIndex - position.entryIndex,
      reason,
      stopDistancePct: position.stopDistancePct,
      entryIndex: position.entryIndex,
      exitIndex,
      entryPrice: position.entryPrice,
      exitPrice,
      stopPrice: position.stopPrice,
      entrySessionKind: position.entrySessionKind,
    });
    position = null;
  };
  for (let i = 1; i < n; i++) {
    const bar = bars[i];
    if (!bar) continue;
    const sessionId = sessionIds[i] ?? -1;
    const kind =
      assignment.sessions[sessionId]?.kind ?? sessionKeyOf(bar.ts).kind;
    const m = maxMa[i];
    const mPrev = maxMa[i - 1];
    const prev = bars[i - 1];
    const isSignal =
      m !== null &&
      m !== undefined &&
      mPrev !== null &&
      mPrev !== undefined &&
      prev !== undefined &&
      bar.c > m &&
      prev.c < mPrev &&
      sessionId === sessionIds[i - 1];
    if (position) {
      // Holding at this bar's start: exits only, no re-entry on
      // this bar even if it is itself a cross-up signal. Such
      // signals are reported separately and never counted as
      // skipped/ignored.
      if (isSignal) {
        if (kind === "day") daySignalsWhileHolding++;
        if (isLastBar[i]) lastBarSignalsWhileHolding++;
      }
      if (bar.l <= position.stopPrice) {
        closeTrade(i, Math.min(position.stopPrice, bar.o), "stopLoss");
      } else {
        const m10 = ma10[i];
        if (m10 !== null && m10 !== undefined && bar.c < m10) {
          closeTrade(i, bar.c, "ma10Exit");
        } else if (
          options.sessionEndExit &&
          sessionId === position.entrySessionId &&
          isLastBar[i]
        ) {
          closeTrade(i, bar.c, "sessionEnd");
        }
      }
      continue;
    }
    if (!isSignal) continue;
    // Flat-state signal: night-only filter first (a day signal
    // on a session's last bar is an ignored day signal, not a
    // skipped last-bar signal), then the session-end skip.
    if (options.nightOnly && kind !== "night") {
      ignoredDaySignals++;
      continue;
    }
    if (options.sessionEndExit && isLastBar[i]) {
      skippedLastBarSignals++;
      continue;
    }
    const stopPrice = minMa[i];
    if (stopPrice === null || stopPrice === undefined) continue;
    position = {
      entryIndex: i,
      entryPrice: bar.c,
      stopPrice,
      stopDistancePct: ((bar.c - stopPrice) / bar.c) * 100,
      entrySessionId: sessionId,
      entrySessionKind: kind,
    };
  }
  if (position) {
    const lastIndex = n - 1;
    const lastBar = bars[lastIndex];
    if (lastBar) closeTrade(lastIndex, lastBar.c, "endOfData");
  }
  return {
    trades,
    skippedLastBarSignals,
    ignoredDaySignals,
    daySignalsWhileHolding,
    lastBarSignalsWhileHolding,
  };
}

function strategy60mVariantRunStats(
  variant: Strategy60mMa10ExitVariantRunStats["variant"],
  label: string,
  options: { nightOnly: boolean; sessionEndExit: boolean },
  simulation: Strategy60mVariantSimulation,
): Strategy60mMa10ExitVariantRunStats {
  const { trades } = simulation;
  const gains = trades.map((t) => t.gainPct);
  const gainsSorted = sortedCopy(gains);
  const gainMean = mean(gains);
  const gainSum = gains.reduce((a, b) => a + b, 0);
  const wins = gains.filter((v) => v > 0);
  const losses = gains.filter((v) => v < 0);
  const zeroCount = gains.filter((v) => v === 0).length;
  let cumulative = 0;
  let peak = 0;
  let maxDrawdown: number | null = trades.length > 0 ? 0 : null;
  for (const gain of gains) {
    cumulative += gain;
    if (cumulative > peak) peak = cumulative;
    if (maxDrawdown !== null && peak - cumulative > maxDrawdown) {
      maxDrawdown = peak - cumulative;
    }
  }
  const holdings = trades.map((t) => t.holdingBars);
  const countOf = (reason: Strategy60mVariantExitReason) =>
    trades.filter((t) => t.reason === reason).length;
  const stopCount = countOf("stopLoss");
  const ma10Count = countOf("ma10Exit");
  const sessionEndCount = countOf("sessionEnd");
  const endOfDataCount = countOf("endOfData");
  const entryCountOf = (kind: SessionKind) =>
    trades.filter((t) => t.entrySessionKind === kind).length;
  const dayEntryCount = entryCountOf("day");
  const nightEntryCount = entryCountOf("night");
  const anomalyEntryCount = entryCountOf("anomaly");
  const gapTrades = trades.filter(
    (t) => t.reason === "stopLoss" && t.exitPrice < t.stopPrice,
  );
  const gapGains = gapTrades.map((t) => t.gainPct);
  const stopDistances = trades.map((t) => t.stopDistancePct);
  const netSum = gainSum - STRATEGY_60M_COST_PCT * trades.length;
  const grossMeanTimesTrades =
    gainMean === null ? 0 : gainMean * trades.length;
  const grossSumMinusCostTimesTrades =
    gainSum - STRATEGY_60M_COST_PCT * trades.length;
  const exitReasonsTotal =
    stopCount + ma10Count + sessionEndCount + endOfDataCount;
  const winLossZeroTotal = wins.length + losses.length + zeroCount;
  const entrySessionTotal =
    dayEntryCount + nightEntryCount + anomalyEntryCount;
  return {
    variant,
    label,
    nightOnly: options.nightOnly,
    sessionEndExit: options.sessionEndExit,
    trades: trades.length,
    winRate: predicateShare(gains, (v) => v > 0),
    winCount: wins.length,
    lossCount: losses.length,
    zeroCount,
    gainPct: {
      mean: gainMean,
      median: percentileType7(gainsSorted, 0.5),
      p10: percentileType7(gainsSorted, 0.1),
      p90: percentileType7(gainsSorted, 0.9),
      sumPctPoints: gainSum,
      netMeanAfterCostPct:
        gainMean === null ? null : gainMean - STRATEGY_60M_COST_PCT,
      netSumAfterCostPctPoints: netSum,
      min: gainsSorted[0] ?? null,
      max: gainsSorted[gainsSorted.length - 1] ?? null,
      meanWinPct: mean(wins),
      meanLossPct: mean(losses),
      maxDrawdownPctPoints: maxDrawdown,
    },
    holdingBars: {
      mean: mean(holdings),
      median: percentileType7(sortedCopy(holdings), 0.5),
    },
    exitReasons: {
      stopLoss: reasonShare(stopCount, trades.length),
      ma10Exit: reasonShare(ma10Count, trades.length),
      sessionEnd: reasonShare(sessionEndCount, trades.length),
      endOfData: reasonShare(endOfDataCount, trades.length),
    },
    openAtEndCount: endOfDataCount,
    entrySession: {
      day: reasonShare(dayEntryCount, trades.length),
      night: reasonShare(nightEntryCount, trades.length),
      anomaly: reasonShare(anomalyEntryCount, trades.length),
    },
    gapThroughStop: {
      count: gapTrades.length,
      shareOfStopLoss: reasonShare(gapTrades.length, stopCount),
      shareOfAllTrades: reasonShare(gapTrades.length, trades.length),
      meanGainPct: mean(gapGains),
      sumPctPoints: gapGains.reduce((a, b) => a + b, 0),
    },
    skippedLastBarSignals: simulation.skippedLastBarSignals,
    ignoredDaySignals: simulation.ignoredDaySignals,
    daySignalsWhileHolding: simulation.daySignalsWhileHolding,
    lastBarSignalsWhileHolding: simulation.lastBarSignalsWhileHolding,
    stopDistancePct: {
      mean: mean(stopDistances),
      median: percentileType7(sortedCopy(stopDistances), 0.5),
    },
    reconciliation: {
      exitReasonsTotal,
      exitReasonsMatchTrades: exitReasonsTotal === trades.length,
      winLossZeroTotal,
      winLossZeroMatchTrades: winLossZeroTotal === trades.length,
      grossSumPctPoints: gainSum,
      grossMeanTimesTrades,
      grossSumMatchesMeanTimesTrades:
        Math.abs(gainSum - grossMeanTimesTrades) < 1e-9,
      netSumPctPoints: netSum,
      grossSumMinusCostTimesTrades,
      netSumMatchesGrossMinusCost:
        Math.abs(netSum - grossSumMinusCostTimesTrades) < 1e-9,
      entrySessionTotal,
      entrySessionMatchesTrades: entrySessionTotal === trades.length,
    },
  };
}

/**
 * Variant A true re-runs over a continuous 60m bar sequence
 * ordered oldest to newest: baselineA (unchanged), nightOnly,
 * sessionEndExit and nightOnlySessionEnd, each re-simulated
 * independently. Pure and read-only.
 */
export function computeStrategy60mMa10ExitVariantsStats(
  bars60m: CrossUpBar[],
): Strategy60mMa10ExitVariantsStats {
  const closes = bars60m.map((b) => b.c);
  const maxMa = maxMaSeries(closes);
  const minMa = minMaSeries(closes);
  const ma10 = ma10Series(closes);
  const assignment = assignSessions(bars60m, false);
  const run = (
    variant: Strategy60mMa10ExitVariantRunStats["variant"],
    label: string,
    options: { nightOnly: boolean; sessionEndExit: boolean },
  ): Strategy60mMa10ExitVariantRunStats =>
    strategy60mVariantRunStats(
      variant,
      label,
      options,
      simulateStrategy60mVariantA(
        bars60m,
        maxMa,
        minMa,
        ma10,
        assignment,
        options,
      ),
    );
  const baselineA = run("baselineA", "版A基準（規則不變）", {
    nightOnly: false,
    sessionEndExit: false,
  });
  const nightOnly = run("nightOnly", "夜盤進場版", {
    nightOnly: true,
    sessionEndExit: false,
  });
  const sessionEndExit = run("sessionEndExit", "盤尾強制出場版", {
    nightOnly: false,
    sessionEndExit: true,
  });
  const nightOnlySessionEnd = run(
    "nightOnlySessionEnd",
    "夜盤進場＋盤尾強制出場版",
    { nightOnly: true, sessionEndExit: true },
  );
  // Reconcile baselineA against the existing variant A path
  // (simulateStrategy60mMa10Exit with the entry-MINMA stop),
  // which this re-run must reproduce exactly.
  const existingA = strategy60mVariantStats(
    "A",
    "版A 停損=進場根MINMA",
    "entryMinMa",
    simulateStrategy60mMa10Exit(
      bars60m,
      maxMa,
      minMa,
      ma10,
      assignment.ids,
      "entryMinMa",
    ),
  );
  const close = (a: number | null, b: number | null): boolean =>
    a === null || b === null ? a === b : Math.abs(a - b) < 1e-9;
  const baselineMatchesExistingVariantA =
    baselineA.trades === existingA.trades &&
    baselineA.winCount === existingA.winRate.count &&
    baselineA.lossCount === existingA.lossCount &&
    baselineA.zeroCount === existingA.zeroCount &&
    close(baselineA.gainPct.mean, existingA.gainPct.mean) &&
    close(baselineA.gainPct.median, existingA.gainPct.median) &&
    close(baselineA.gainPct.sumPctPoints, existingA.gainPct.sumPctPoints) &&
    close(
      baselineA.gainPct.netMeanAfterCostPct,
      existingA.gainPct.netMeanAfterCostPct,
    ) &&
    close(
      baselineA.gainPct.netSumAfterCostPctPoints,
      existingA.gainPct.netSumAfterCostPctPoints,
    ) &&
    close(baselineA.gainPct.min, existingA.gainPct.min) &&
    close(baselineA.gainPct.max, existingA.gainPct.max) &&
    close(baselineA.gainPct.meanWinPct, existingA.gainPct.meanWinPct) &&
    close(baselineA.gainPct.meanLossPct, existingA.gainPct.meanLossPct) &&
    close(
      baselineA.gainPct.maxDrawdownPctPoints,
      existingA.gainPct.maxDrawdownPctPoints,
    ) &&
    close(baselineA.holdingBars.mean, existingA.holdingBars.mean) &&
    close(baselineA.holdingBars.median, existingA.holdingBars.median) &&
    baselineA.exitReasons.stopLoss.count ===
      (existingA.exitReasons.stopLoss?.count ?? -1) &&
    baselineA.exitReasons.ma10Exit.count ===
      existingA.exitReasons.ma10Exit.count &&
    baselineA.exitReasons.endOfData.count ===
      existingA.exitReasons.endOfData.count &&
    baselineA.exitReasons.sessionEnd.count === 0 &&
    baselineA.openAtEndCount === existingA.openAtEndCount;
  const firstBar = bars60m[0];
  const lastBar = bars60m[bars60m.length - 1];
  return {
    coverage: {
      barCount: bars60m.length,
      firstBar: firstBar ? barTime(firstBar) : null,
      lastBar: lastBar ? barTime(lastBar) : null,
    },
    costPct: STRATEGY_60M_COST_PCT,
    baselineA,
    nightOnly,
    sessionEndExit,
    nightOnlySessionEnd,
    reconciliation: {
      baselineMatchesExistingVariantA,
      baselineTrades: baselineA.trades,
      existingVariantATrades: existingA.trades,
      baselineGrossSumPctPoints: baselineA.gainPct.sumPctPoints,
      existingVariantAGrossSumPctPoints: existingA.gainPct.sumPctPoints,
      baselineWinCount: baselineA.winCount,
      existingVariantAWinCount: existingA.winRate.count,
    },
    notes: STRATEGY_60M_VARIANTS_NOTES,
  };
}

const STRATEGY_60M_POINTS_NOTES =
  "strategy60mMa10ExitPoints 為版A（strategy60mMa10Exit 版A：60K 上穿 MAXMA 收盤進場、停損固定進場根 MINMA 盤中低點觸及出場、跳空用開盤、收盤跌破 MA10 出場、持倉跨 session 不重複進場）與只做夜盤進場版（strategy60mMa10ExitVariants 的 nightOnly）同一批交易的點數損益唯讀再彙總，不改策略、不重跑不同口徑。每筆點數=出場價-進場價，保留小數不四捨五入（停損出場價為進場根 MINMA 均線值、可能非整數；跳空停損出場價為開盤價、MA10 出場與結尾結算為收盤價，皆同既有漲幅%口徑的進出場價）。variantA 與 nightOnly 各報：交易筆數 trades、漲幅%總和 grossSumPctPoints（百分點，勾稽用）、毛總點數 points.grossSum、平均每筆毛點數 grossMean、中位數點數 grossMedian（type7）、扣每邊 2 點成本（每筆扣 4 點，costPointsPerSide=2、costPointsPerTrade=4）後淨總點數 netSumAfter4PointsCost 與淨平均 netMeanAfter4PointsCost、扣每筆 0.03% 成本換算點數對照（逐筆成本點數=進場價×0.03%，合計 costPctPointsSum，扣後淨總點數 netSumAfterCostPctPoints 與淨平均 netMeanAfterCostPctPoints）、點數累積曲線最大回撤（依交易出場順序逐筆累加、起點 0 的最大峰谷回落，毛 maxDrawdownGross 與扣 4 點版 maxDrawdownNetAfter4PointsCost）、最大單筆獲利/虧損點數 maxWin/maxLoss、平均獲利筆/虧損筆點數 meanWin/meanLoss（獲利筆=毛點數>0、虧損筆=毛點數<0，附 winCount/lossCount/zeroCount）。reconciliation 驗證兩版筆數與漲幅%總和與既有 strategy60mMa10Exit 版A、strategy60mMa10ExitVariants.nightOnly 一致（總和容差 1e-9 百分點）。coverage 為模擬覆蓋的 60K 根數與起訖時間；無交易時總和為 0、平均/中位數/極值/回撤為 null。";

const STRATEGY_60M_POINTS_COST_PER_SIDE = 2;
const STRATEGY_60M_POINTS_COST_PER_TRADE =
  STRATEGY_60M_POINTS_COST_PER_SIDE * 2;

/** Largest peak-to-trough decline of a cumulative series from 0. */
function maxDrawdownOf(values: number[]): number | null {
  if (values.length === 0) return null;
  let cumulative = 0;
  let peak = 0;
  let maxDrawdown = 0;
  for (const value of values) {
    cumulative += value;
    if (cumulative > peak) peak = cumulative;
    if (peak - cumulative > maxDrawdown) maxDrawdown = peak - cumulative;
  }
  return maxDrawdown;
}

function strategy60mPointsRunStats(
  variant: Strategy60mPointsRunStats["variant"],
  label: string,
  trades: { entryPrice: number; exitPrice: number; gainPct: number }[],
): Strategy60mPointsRunStats {
  // Trades arrive in exit order (one position at a time), which
  // is the order the cumulative points curve accumulates in.
  const points = trades.map((t) => t.exitPrice - t.entryPrice);
  const pointsSorted = sortedCopy(points);
  const grossSum = points.reduce((a, b) => a + b, 0);
  const grossMean = mean(points);
  const netPoints = points.map(
    (v) => v - STRATEGY_60M_POINTS_COST_PER_TRADE,
  );
  const costPctPointsSum = trades.reduce(
    (a, t) => a + t.entryPrice * (STRATEGY_60M_COST_PCT / 100),
    0,
  );
  const wins = points.filter((v) => v > 0);
  const losses = points.filter((v) => v < 0);
  return {
    variant,
    label,
    trades: trades.length,
    grossSumPctPoints: trades.reduce((a, t) => a + t.gainPct, 0),
    points: {
      grossSum,
      grossMean,
      grossMedian: percentileType7(pointsSorted, 0.5),
      netSumAfter4PointsCost:
        grossSum - STRATEGY_60M_POINTS_COST_PER_TRADE * trades.length,
      netMeanAfter4PointsCost:
        grossMean === null
          ? null
          : grossMean - STRATEGY_60M_POINTS_COST_PER_TRADE,
      costPctPointsSum,
      netSumAfterCostPctPoints: grossSum - costPctPointsSum,
      netMeanAfterCostPctPoints:
        trades.length === 0
          ? null
          : (grossSum - costPctPointsSum) / trades.length,
      maxDrawdownGross: maxDrawdownOf(points),
      maxDrawdownNetAfter4PointsCost: maxDrawdownOf(netPoints),
      maxWin: pointsSorted[pointsSorted.length - 1] ?? null,
      maxLoss: pointsSorted[0] ?? null,
      winCount: wins.length,
      lossCount: losses.length,
      zeroCount: points.filter((v) => v === 0).length,
      meanWin: mean(wins),
      meanLoss: mean(losses),
    },
  };
}

/**
 * Points P&L for variant A and the nightOnly re-run over a
 * continuous 60m bar sequence ordered oldest to newest, over
 * the identical trades behind strategy60mMa10Exit variant A
 * and strategy60mMa10ExitVariants.nightOnly. Pure and
 * read-only.
 */
export function computeStrategy60mMa10ExitPointsStats(
  bars60m: CrossUpBar[],
): Strategy60mMa10ExitPointsStats {
  const closes = bars60m.map((b) => b.c);
  const maxMa = maxMaSeries(closes);
  const minMa = minMaSeries(closes);
  const ma10 = ma10Series(closes);
  const assignment = assignSessions(bars60m, false);
  const variantATrades = simulateStrategy60mMa10Exit(
    bars60m,
    maxMa,
    minMa,
    ma10,
    assignment.ids,
    "entryMinMa",
  );
  const nightOnlyTrades = simulateStrategy60mVariantA(
    bars60m,
    maxMa,
    minMa,
    ma10,
    assignment,
    { nightOnly: true, sessionEndExit: false },
  ).trades;
  const variantA = strategy60mPointsRunStats(
    "A",
    "版A 停損=進場根MINMA",
    variantATrades,
  );
  const nightOnly = strategy60mPointsRunStats(
    "nightOnly",
    "夜盤進場版",
    nightOnlyTrades,
  );
  // Reconcile against the existing gain% statistics paths,
  // which these identical trades must reproduce exactly.
  const existingVariantA = strategy60mVariantStats(
    "A",
    "版A 停損=進場根MINMA",
    "entryMinMa",
    variantATrades,
  );
  const existingNightOnly = strategy60mVariantRunStats(
    "nightOnly",
    "夜盤進場版",
    { nightOnly: true, sessionEndExit: false },
    {
      trades: nightOnlyTrades,
      skippedLastBarSignals: 0,
      ignoredDaySignals: 0,
      daySignalsWhileHolding: 0,
      lastBarSignalsWhileHolding: 0,
    },
  );
  const firstBar = bars60m[0];
  const lastBar = bars60m[bars60m.length - 1];
  return {
    coverage: {
      barCount: bars60m.length,
      firstBar: firstBar ? barTime(firstBar) : null,
      lastBar: lastBar ? barTime(lastBar) : null,
    },
    costPointsPerSide: STRATEGY_60M_POINTS_COST_PER_SIDE,
    costPointsPerTrade: STRATEGY_60M_POINTS_COST_PER_TRADE,
    costPct: STRATEGY_60M_COST_PCT,
    variantA,
    nightOnly,
    reconciliation: {
      variantATrades: variantA.trades,
      existingVariantATrades: existingVariantA.trades,
      variantATradesMatch: variantA.trades === existingVariantA.trades,
      variantAGrossSumPctPoints: variantA.grossSumPctPoints,
      existingVariantAGrossSumPctPoints:
        existingVariantA.gainPct.sumPctPoints,
      variantAGrossSumPctMatches:
        Math.abs(
          variantA.grossSumPctPoints -
            existingVariantA.gainPct.sumPctPoints,
        ) < 1e-9,
      nightOnlyTrades: nightOnly.trades,
      existingNightOnlyTrades: existingNightOnly.trades,
      nightOnlyTradesMatch: nightOnly.trades === existingNightOnly.trades,
      nightOnlyGrossSumPctPoints: nightOnly.grossSumPctPoints,
      existingNightOnlyGrossSumPctPoints:
        existingNightOnly.gainPct.sumPctPoints,
      nightOnlyGrossSumPctMatches:
        Math.abs(
          nightOnly.grossSumPctPoints -
            existingNightOnly.gainPct.sumPctPoints,
        ) < 1e-9,
    },
    notes: STRATEGY_60M_POINTS_NOTES,
  };
}

const STRATEGY_60M_NIGHT_ONLY_ROBUSTNESS_NOTES =
  "strategy60mMa10ExitNightOnlyRobustness 為只做夜盤進場版（strategy60mMa10ExitVariants 的 nightOnly：60K 上穿 MAXMA 訊號 K 收盤進場、只接受夜盤訊號、日盤訊號忽略且不佔倉真重跑、停損固定進場根 MINMA 盤中低點觸及出場跳空用開盤、收盤跌破 MA10 出場、持倉跨日夜盤）同一批交易的唯讀穩健性拆解，重用同一套交易產生邏輯（simulateStrategy60mVariantA 夜盤版），不改策略、不另寫近似邏輯。以點數為主、%為輔：每筆毛點數=出場價-進場價（保留小數，停損出場價為進場根 MINMA 可能非整數），淨點數=毛點數-每筆 4 點成本（每邊 2 點）；毛%總和為逐筆漲幅%=(出場/進場-1)*100 加總（百分點），扣成本%總和再減每筆 0.03%。勝率=毛點數>0 筆數占比（附 winCount/lossCount/zeroCount）。年代固定 2011-2015/2016-2020/2021-2023/2024-2026、逐年固定列 2011..2026（無交易年份筆數 0、平均 null、淨點數 0 不計負年），分組依進場 K 起始時間的 Asia/Taipei 日曆年；落在固定年代/逐年範圍外的交易計入 reconciliation.outsideEraTrades/outsideYearRangeTrades 且不併入任一組。negativeNetYears 為逐年淨點數<0 的年份；worstYear/bestYear 為有交易年份中淨點數最低/最高者（同值取較早年）。獲利集中度 concentration 依毛點數由大到小（同值以進場先後）取前 5/10/20 筆，報毛點數合計、占毛總點數比例 shareOfGrossSumPct（百分比，毛總為 0 時 null）及逐筆明細；exTop10 為去掉前 10 筆後其餘交易的筆數、毛/淨總點數、淨平均（除以剩餘筆數）與淨總是否轉負。% 口徑集中度 concentrationPct 依毛%（gainPct）由大到小（同值以進場先後）取前 5/10/20 筆，報毛%合計 sumPctPoints（百分點）、占毛%總和比例 shareOfGrossSumPct（百分比，毛%總和為 0 時 null）及逐筆明細（與 concentration 同一 tradeDetail 格式）；pointsRankedTop10 為依毛點排序的前 10 筆（與 concentration.top10 同一批）在 % 口徑的合計與占比；exTop10Pct 為去掉 % 排序前 10 筆後其餘交易的筆數、毛%總和、扣每筆 0.03% 後總和 netSumPctPoints、扣成本平均 netMeanPct（netSum/剩餘筆數，無剩餘時 null）與扣成本總和是否轉負 netTurnsNegative。進場價位 entryPriceLevel 報進場價 entryPrice 平均：全期 overall、2017-2019 年進場 pooled2017_2019、2026 年進場 year2026（各附筆數，年份依進場 K 起始時間 Asia/Taipei 日曆年、與 years 分組一致），及倍數 ratio2026ToOverall、ratio2026To2017_2019（分組為空或分母為 0 時 null）。year2026Divergence 報 2026 年進場交易的筆數、毛/淨%總和（淨扣 0.03%/筆）、毛/淨點總和（淨扣 4 點/筆）、平均進場價，並量化位階效應：effectiveEntryLevel2026=2026 毛點總和/(2026 毛%總和/100)（毛%總和為 0 時 null）、counterfactualGrossPointsAt2017_2019Level=(2026 毛%總和/100)*2017-2019 平均進場價、counterfactualNetPointsAt2017_2019Level=上項-4*2026 筆數（無 2017-2019 平均進場價時兩者 null），全期 effectiveEntryLevelOverall 同式。跳空穿停損 gapThroughStop 沿用 variants 同一判定：停損出場中出場價<停損價（等價於出場根 open<停損價），報筆數、占停損出場與占全部交易比例、合計/平均毛點數與合計/平均漲幅%。回撤 drawdown 以交易順序（出場順序，單倉不重疊）累積淨點數曲線（起點 0、每筆扣 4 點）計最大回撤：peak 為回撤高點（取低點之前最後一次達成該高點值的交易；高點為起點 0 時 isStart=true、time=null、曆時欄位 null），trough 為其後低點，時間皆為該交易出場 K 的起始時間（Asia/Taipei，與逐筆明細 exitTime 同口徑），peakToTroughDays 為高點到低點的曆時天數（小數），tradesPeakToTrough 為高點之後至低點含低點的交易筆數；recovery 為低點之後累積淨點數首次回到>=高點值的交易與 underwaterDays（高點到恢復的曆時天數），未恢復時 recovered=false 並附最後累積值 finalCumulativeNetPoints 與距高點差距 shortfallFromPeakPoints（高點值-最後累積值，恢復後可為負）；最大回撤為 0 時 trough 為 null。最長連續虧損 longestLosingStreak 分別以淨點數<0（net）與毛點數<0（gross）計（同長取最早一段），附起訖交易序號（1 起算，交易順序）、起訖進場/出場時間與該段毛/淨點數合計；無虧損筆時 count=0、時間 null。reconciliation 驗證年代/逐年筆數與毛/淨點數加總與全期勾稽，並與既有 strategy60mMa10ExitVariants.nightOnly（筆數、勝場、毛%總和、跳空筆數與合計%）及 strategy60mMa10ExitPoints.nightOnly（毛/淨總點數、淨點數最大回撤）逐項勾稽（浮點容差 1e-9）。coverage 為模擬覆蓋的 60K 根數與起訖時間。";

function nightOnlyRobustnessGroup(
  trades: Strategy60mVariantTrade[],
): Strategy60mNightOnlyRobustnessGroupStats {
  const points = trades.map((t) => t.exitPrice - t.entryPrice);
  const grossSumPoints = points.reduce((a, b) => a + b, 0);
  const grossMeanPoints = mean(points);
  const grossSumPctPoints = trades.reduce((a, t) => a + t.gainPct, 0);
  return {
    trades: trades.length,
    winCount: points.filter((v) => v > 0).length,
    lossCount: points.filter((v) => v < 0).length,
    zeroCount: points.filter((v) => v === 0).length,
    winRate: predicateShare(points, (v) => v > 0),
    grossSumPoints,
    grossMeanPoints,
    netSumPoints:
      grossSumPoints - STRATEGY_60M_POINTS_COST_PER_TRADE * trades.length,
    netMeanPoints:
      grossMeanPoints === null
        ? null
        : grossMeanPoints - STRATEGY_60M_POINTS_COST_PER_TRADE,
    grossSumPctPoints,
    netSumPctPoints: grossSumPctPoints - STRATEGY_60M_COST_PCT * trades.length,
  };
}

/**
 * Robustness breakdown of the night-only-entry re-run over a
 * continuous 60m bar sequence ordered oldest to newest: runs the
 * identical nightOnly simulation behind
 * strategy60mMa10ExitVariants.nightOnly /
 * strategy60mMa10ExitPoints.nightOnly and re-aggregates those
 * trades points-first. Pure and read-only.
 */
export function computeStrategy60mMa10ExitNightOnlyRobustness(
  bars60m: CrossUpBar[],
): Strategy60mMa10ExitNightOnlyRobustnessStats {
  const closes = bars60m.map((b) => b.c);
  const trades = simulateStrategy60mVariantA(
    bars60m,
    maxMaSeries(closes),
    minMaSeries(closes),
    ma10Series(closes),
    assignSessions(bars60m, false),
    { nightOnly: true, sessionEndExit: false },
  ).trades;
  const entryTsOf = (t: Strategy60mVariantTrade): number =>
    bars60m[t.entryIndex]?.ts ?? 0;
  const exitTsOf = (t: Strategy60mVariantTrade): number =>
    bars60m[t.exitIndex]?.ts ?? 0;
  const entryYearOf = (t: Strategy60mVariantTrade): number =>
    Number(taipeiDateAndMinute(entryTsOf(t)).date.slice(0, 4));
  const pointsOf = (t: Strategy60mVariantTrade): number =>
    t.exitPrice - t.entryPrice;

  const overallGroup = nightOnlyRobustnessGroup(trades);
  const grossSumPoints = overallGroup.grossSumPoints;
  const netPoints = trades.map(
    (t) => pointsOf(t) - STRATEGY_60M_POINTS_COST_PER_TRADE,
  );

  const eras = ROBUSTNESS_ERAS.map((era) => ({
    label: era.label,
    startYear: era.startYear,
    endYear: era.endYear,
    ...nightOnlyRobustnessGroup(
      trades.filter((t) => {
        const y = entryYearOf(t);
        return y >= era.startYear && y <= era.endYear;
      }),
    ),
  }));
  const years: Strategy60mNightOnlyRobustnessYearStats[] = [];
  for (let y = ROBUSTNESS_YEAR_START; y <= ROBUSTNESS_YEAR_END; y++) {
    const group = nightOnlyRobustnessGroup(
      trades.filter((t) => entryYearOf(t) === y),
    );
    years.push({ year: y, ...group, netNegative: group.netSumPoints < 0 });
  }
  const tradedYears = years.filter((y) => y.trades > 0);
  const worstYearRow = tradedYears.reduce<
    Strategy60mNightOnlyRobustnessYearStats | null
  >(
    (best, y) =>
      best === null || y.netSumPoints < best.netSumPoints ? y : best,
    null,
  );
  const bestYearRow = tradedYears.reduce<
    Strategy60mNightOnlyRobustnessYearStats | null
  >(
    (best, y) =>
      best === null || y.netSumPoints > best.netSumPoints ? y : best,
    null,
  );

  const ranked = [...trades].sort(
    (a, b) => pointsOf(b) - pointsOf(a) || a.entryIndex - b.entryIndex,
  );
  const tradeDetail = (
    t: Strategy60mVariantTrade,
  ): Strategy60mNightOnlyRobustnessTradeDetail => ({
    entryTime: {
      epochSec: entryTsOf(t) / 1000,
      taipei: formatTaipei(entryTsOf(t)),
    },
    exitTime: {
      epochSec: exitTsOf(t) / 1000,
      taipei: formatTaipei(exitTsOf(t)),
    },
    entryPrice: t.entryPrice,
    exitPrice: t.exitPrice,
    grossPoints: pointsOf(t),
    netPoints: pointsOf(t) - STRATEGY_60M_POINTS_COST_PER_TRADE,
    gainPct: t.gainPct,
    exitReason: t.reason,
  });
  const topSlice = (
    n: number,
  ): Strategy60mNightOnlyRobustnessTopSlice => {
    const top = ranked.slice(0, n);
    const sumPoints = top.reduce((a, t) => a + pointsOf(t), 0);
    return {
      count: top.length,
      sumPoints,
      shareOfGrossSumPct:
        grossSumPoints === 0 ? null : (sumPoints / grossSumPoints) * 100,
      trades: top.map(tradeDetail),
    };
  };
  const droppedTop10 = new Set(
    ranked.slice(0, 10).map((t) => t.entryIndex),
  );
  const exTop10Group = nightOnlyRobustnessGroup(
    trades.filter((t) => !droppedTop10.has(t.entryIndex)),
  );

  // The same concentration on the gain% basis, plus entry-price
  // levels and the 2026 points-vs-% divergence, all over the
  // identical trades.
  const grossSumPctPoints = overallGroup.grossSumPctPoints;
  const rankedPct = [...trades].sort(
    (a, b) => b.gainPct - a.gainPct || a.entryIndex - b.entryIndex,
  );
  const topSlicePct = (
    slice: Strategy60mVariantTrade[],
  ): Strategy60mNightOnlyRobustnessTopSlicePct => {
    const sumPctPoints = slice.reduce((a, t) => a + t.gainPct, 0);
    return {
      count: slice.length,
      sumPctPoints,
      shareOfGrossSumPct:
        grossSumPctPoints === 0
          ? null
          : (sumPctPoints / grossSumPctPoints) * 100,
      trades: slice.map(tradeDetail),
    };
  };
  const droppedTop10Pct = new Set(
    rankedPct.slice(0, 10).map((t) => t.entryIndex),
  );
  const exTop10PctGroup = nightOnlyRobustnessGroup(
    trades.filter((t) => !droppedTop10Pct.has(t.entryIndex)),
  );

  const entryLevelOf = (group: Strategy60mVariantTrade[]) => ({
    trades: group.length,
    meanEntryPrice: mean(group.map((t) => t.entryPrice)),
  });
  const overallEntryLevel = entryLevelOf(trades);
  const pooled2017_2019EntryLevel = entryLevelOf(
    trades.filter((t) => {
      const y = entryYearOf(t);
      return y >= 2017 && y <= 2019;
    }),
  );
  const trades2026 = trades.filter((t) => entryYearOf(t) === 2026);
  const year2026EntryLevel = entryLevelOf(trades2026);
  const ratioOf = (
    numerator: number | null,
    denominator: number | null,
  ): number | null =>
    numerator === null || denominator === null || denominator === 0
      ? null
      : numerator / denominator;
  const group2026 = nightOnlyRobustnessGroup(trades2026);
  const effectiveEntryLevel = (
    grossPoints: number,
    grossPctPoints: number,
  ): number | null =>
    grossPctPoints === 0 ? null : grossPoints / (grossPctPoints / 100);
  const counterfactualGross2026 =
    pooled2017_2019EntryLevel.meanEntryPrice === null
      ? null
      : (group2026.grossSumPctPoints / 100) *
        pooled2017_2019EntryLevel.meanEntryPrice;

  const stopTrades = trades.filter((t) => t.reason === "stopLoss");
  const gapTrades = stopTrades.filter((t) => t.exitPrice < t.stopPrice);
  const gapPoints = gapTrades.map(pointsOf);
  const gapGains = gapTrades.map((t) => t.gainPct);

  // Maximum drawdown of the cumulative net-points curve, with
  // the peak / trough / recovery detail. The peak index updates
  // on >= so it is the last attainment of the peak value before
  // the trough; the starting 0 is a peak with tradeNo 0.
  const cumulativeNet: number[] = [];
  {
    let cumulative = 0;
    for (const v of netPoints) {
      cumulative += v;
      cumulativeNet.push(cumulative);
    }
  }
  const finalCumulativeNetPoints =
    cumulativeNet[cumulativeNet.length - 1] ?? 0;
  let peakValue = 0;
  let peakTradeNo = 0;
  let bestDrawdown = 0;
  let bestPeakValue = 0;
  let bestPeakTradeNo = 0;
  let bestTroughValue: number | null = null;
  let bestTroughTradeNo: number | null = null;
  cumulativeNet.forEach((cumulative, i) => {
    if (cumulative >= peakValue) {
      peakValue = cumulative;
      peakTradeNo = i + 1;
    } else if (peakValue - cumulative > bestDrawdown) {
      bestDrawdown = peakValue - cumulative;
      bestPeakValue = peakValue;
      bestPeakTradeNo = peakTradeNo;
      bestTroughValue = cumulative;
      bestTroughTradeNo = i + 1;
    }
  });
  const hasTrades = trades.length > 0;
  // With no drawdown at all the reported peak is the curve's
  // highest attainment and there is no trough.
  const reportedPeakValue = bestTroughTradeNo === null ? peakValue : bestPeakValue;
  const reportedPeakTradeNo =
    bestTroughTradeNo === null ? peakTradeNo : bestPeakTradeNo;
  const peakTrade =
    reportedPeakTradeNo > 0 ? trades[reportedPeakTradeNo - 1] : undefined;
  const peakTimeMs = peakTrade ? exitTsOf(peakTrade) : null;
  const troughTrade =
    bestTroughTradeNo !== null ? trades[bestTroughTradeNo - 1] : undefined;
  const troughTimeMs = troughTrade ? exitTsOf(troughTrade) : null;
  let recoveryTradeNo: number | null = null;
  if (bestTroughTradeNo !== null) {
    for (let i = bestTroughTradeNo; i < cumulativeNet.length; i++) {
      const cumulative = cumulativeNet[i];
      if (cumulative !== undefined && cumulative >= reportedPeakValue) {
        recoveryTradeNo = i + 1;
        break;
      }
    }
  }
  const recoveryTrade =
    recoveryTradeNo !== null ? trades[recoveryTradeNo - 1] : undefined;
  const recoveryTimeMs = recoveryTrade ? exitTsOf(recoveryTrade) : null;
  const daysBetween = (fromMs: number | null, toMs: number | null) =>
    fromMs === null || toMs === null ? null : (toMs - fromMs) / 86400000;

  const losingStreak = (
    isLoss: (t: Strategy60mVariantTrade) => boolean,
  ): Strategy60mNightOnlyRobustnessLosingStreak => {
    let bestStart = -1;
    let bestLength = 0;
    let runStart = -1;
    trades.forEach((t, i) => {
      if (isLoss(t)) {
        if (runStart === -1) runStart = i;
        const length = i - runStart + 1;
        if (length > bestLength) {
          bestLength = length;
          bestStart = runStart;
        }
      } else {
        runStart = -1;
      }
    });
    if (bestStart === -1) {
      return {
        count: 0,
        startTradeNo: null,
        endTradeNo: null,
        startEntryTime: null,
        startExitTime: null,
        endEntryTime: null,
        endExitTime: null,
        grossSumPoints: 0,
        netSumPoints: 0,
      };
    }
    const slice = trades.slice(bestStart, bestStart + bestLength);
    const first = slice[0];
    const last = slice[slice.length - 1];
    const grossSum = slice.reduce((a, t) => a + pointsOf(t), 0);
    const timeOf = (ts: number): BarTime => ({
      epochSec: ts / 1000,
      taipei: formatTaipei(ts),
    });
    return {
      count: bestLength,
      startTradeNo: bestStart + 1,
      endTradeNo: bestStart + bestLength,
      startEntryTime: first ? timeOf(entryTsOf(first)) : null,
      startExitTime: first ? timeOf(exitTsOf(first)) : null,
      endEntryTime: last ? timeOf(entryTsOf(last)) : null,
      endExitTime: last ? timeOf(exitTsOf(last)) : null,
      grossSumPoints: grossSum,
      netSumPoints:
        grossSum - STRATEGY_60M_POINTS_COST_PER_TRADE * slice.length,
    };
  };

  // Reconcile against the existing nightOnly statistics paths
  // over these identical trades.
  const existingNightOnly = strategy60mVariantRunStats(
    "nightOnly",
    "夜盤進場版",
    { nightOnly: true, sessionEndExit: false },
    {
      trades,
      skippedLastBarSignals: 0,
      ignoredDaySignals: 0,
      daySignalsWhileHolding: 0,
      lastBarSignalsWhileHolding: 0,
    },
  );
  const existingPoints = strategy60mPointsRunStats(
    "nightOnly",
    "夜盤進場版",
    trades,
  );
  const close = (a: number | null, b: number | null): boolean =>
    a === null || b === null ? a === b : Math.abs(a - b) < 1e-9;

  const eraTrades = eras.reduce((a, e) => a + e.trades, 0);
  const eraGrossSumPoints = eras.reduce((a, e) => a + e.grossSumPoints, 0);
  const eraNetSumPoints = eras.reduce((a, e) => a + e.netSumPoints, 0);
  const yearTrades = years.reduce((a, y) => a + y.trades, 0);
  const yearGrossSumPoints = years.reduce(
    (a, y) => a + y.grossSumPoints,
    0,
  );
  const yearNetSumPoints = years.reduce((a, y) => a + y.netSumPoints, 0);
  const groupsMatchTotal = (
    count: number,
    gross: number,
    net: number,
  ): boolean =>
    count === trades.length &&
    Math.abs(gross - grossSumPoints) < 1e-9 &&
    Math.abs(net - overallGroup.netSumPoints) < 1e-9;

  const firstBar = bars60m[0];
  const lastBar = bars60m[bars60m.length - 1];
  return {
    variant: "nightOnly",
    label: "夜盤進場版",
    coverage: {
      barCount: bars60m.length,
      firstBar: firstBar ? barTime(firstBar) : null,
      lastBar: lastBar ? barTime(lastBar) : null,
    },
    costPointsPerTrade: STRATEGY_60M_POINTS_COST_PER_TRADE,
    costPct: STRATEGY_60M_COST_PCT,
    overall: {
      ...overallGroup,
      maxDrawdownGrossPoints: maxDrawdownOf(trades.map(pointsOf)),
      maxDrawdownNetPoints: maxDrawdownOf(netPoints),
      maxDrawdownPctPoints: existingNightOnly.gainPct.maxDrawdownPctPoints,
    },
    eras,
    years,
    negativeNetYears: years.filter((y) => y.netNegative).map((y) => y.year),
    worstYear: worstYearRow
      ? {
          year: worstYearRow.year,
          trades: worstYearRow.trades,
          netSumPoints: worstYearRow.netSumPoints,
        }
      : null,
    bestYear: bestYearRow
      ? {
          year: bestYearRow.year,
          trades: bestYearRow.trades,
          netSumPoints: bestYearRow.netSumPoints,
        }
      : null,
    concentration: {
      grossSumPoints,
      top5: topSlice(5),
      top10: topSlice(10),
      top20: topSlice(20),
      exTop10: {
        trades: exTop10Group.trades,
        grossSumPoints: exTop10Group.grossSumPoints,
        netSumPoints: exTop10Group.netSumPoints,
        netMeanPoints: exTop10Group.netMeanPoints,
        netTurnsNegative: exTop10Group.netSumPoints < 0,
      },
    },
    concentrationPct: {
      grossSumPctPoints,
      top5: topSlicePct(rankedPct.slice(0, 5)),
      top10: topSlicePct(rankedPct.slice(0, 10)),
      top20: topSlicePct(rankedPct.slice(0, 20)),
      pointsRankedTop10: topSlicePct(ranked.slice(0, 10)),
      exTop10Pct: {
        trades: exTop10PctGroup.trades,
        grossSumPctPoints: exTop10PctGroup.grossSumPctPoints,
        netSumPctPoints: exTop10PctGroup.netSumPctPoints,
        netMeanPct:
          exTop10PctGroup.trades === 0
            ? null
            : exTop10PctGroup.netSumPctPoints / exTop10PctGroup.trades,
        netTurnsNegative: exTop10PctGroup.netSumPctPoints < 0,
      },
    },
    entryPriceLevel: {
      overall: overallEntryLevel,
      pooled2017_2019: pooled2017_2019EntryLevel,
      year2026: year2026EntryLevel,
      ratio2026ToOverall: ratioOf(
        year2026EntryLevel.meanEntryPrice,
        overallEntryLevel.meanEntryPrice,
      ),
      ratio2026To2017_2019: ratioOf(
        year2026EntryLevel.meanEntryPrice,
        pooled2017_2019EntryLevel.meanEntryPrice,
      ),
    },
    year2026Divergence: {
      trades: group2026.trades,
      grossSumPctPoints: group2026.grossSumPctPoints,
      netSumPctPoints: group2026.netSumPctPoints,
      grossSumPoints: group2026.grossSumPoints,
      netSumPoints: group2026.netSumPoints,
      meanEntryPrice: year2026EntryLevel.meanEntryPrice,
      effectiveEntryLevel2026: effectiveEntryLevel(
        group2026.grossSumPoints,
        group2026.grossSumPctPoints,
      ),
      counterfactualGrossPointsAt2017_2019Level: counterfactualGross2026,
      counterfactualNetPointsAt2017_2019Level:
        counterfactualGross2026 === null
          ? null
          : counterfactualGross2026 -
            STRATEGY_60M_POINTS_COST_PER_TRADE * group2026.trades,
      effectiveEntryLevelOverall: effectiveEntryLevel(
        grossSumPoints,
        grossSumPctPoints,
      ),
    },
    gapThroughStop: {
      stopLossTrades: stopTrades.length,
      count: gapTrades.length,
      shareOfStopLoss: reasonShare(gapTrades.length, stopTrades.length),
      shareOfAllTrades: reasonShare(gapTrades.length, trades.length),
      sumPoints: gapPoints.reduce((a, b) => a + b, 0),
      meanPoints: mean(gapPoints),
      sumPctPoints: gapGains.reduce((a, b) => a + b, 0),
      meanGainPct: mean(gapGains),
    },
    drawdown: {
      maxDrawdownNetPoints: hasTrades ? bestDrawdown : null,
      peak: hasTrades
        ? {
            value: reportedPeakValue,
            isStart: reportedPeakTradeNo === 0,
            tradeNo: reportedPeakTradeNo,
            time:
              peakTimeMs === null
                ? null
                : {
                    epochSec: peakTimeMs / 1000,
                    taipei: formatTaipei(peakTimeMs),
                  },
          }
        : null,
      trough:
        bestTroughTradeNo !== null &&
        bestTroughValue !== null &&
        troughTimeMs !== null
          ? {
              value: bestTroughValue,
              tradeNo: bestTroughTradeNo,
              time: {
                epochSec: troughTimeMs / 1000,
                taipei: formatTaipei(troughTimeMs),
              },
            }
          : null,
      peakToTroughDays: daysBetween(peakTimeMs, troughTimeMs),
      tradesPeakToTrough:
        bestTroughTradeNo === null
          ? null
          : bestTroughTradeNo - reportedPeakTradeNo,
      recovery: {
        recovered: bestTroughTradeNo === null ? hasTrades : recoveryTradeNo !== null,
        time:
          recoveryTimeMs === null
            ? null
            : {
                epochSec: recoveryTimeMs / 1000,
                taipei: formatTaipei(recoveryTimeMs),
              },
        tradeNo: recoveryTradeNo,
        underwaterDays:
          bestTroughTradeNo === null
            ? hasTrades
              ? 0
              : null
            : daysBetween(peakTimeMs, recoveryTimeMs),
        finalCumulativeNetPoints,
        shortfallFromPeakPoints: hasTrades
          ? reportedPeakValue - finalCumulativeNetPoints
          : null,
      },
    },
    longestLosingStreak: {
      net: losingStreak(
        (t) => pointsOf(t) - STRATEGY_60M_POINTS_COST_PER_TRADE < 0,
      ),
      gross: losingStreak((t) => pointsOf(t) < 0),
    },
    reconciliation: {
      totalTrades: trades.length,
      grossSumPoints,
      netSumPoints: overallGroup.netSumPoints,
      eraTrades,
      eraGrossSumPoints,
      eraNetSumPoints,
      outsideEraTrades: trades.length - eraTrades,
      erasMatchTotal: groupsMatchTotal(
        eraTrades,
        eraGrossSumPoints,
        eraNetSumPoints,
      ),
      yearTrades,
      yearGrossSumPoints,
      yearNetSumPoints,
      outsideYearRangeTrades: trades.length - yearTrades,
      yearsMatchTotal: groupsMatchTotal(
        yearTrades,
        yearGrossSumPoints,
        yearNetSumPoints,
      ),
      existingNightOnlyTrades: existingNightOnly.trades,
      tradesMatchExistingNightOnly:
        trades.length === existingNightOnly.trades,
      existingNightOnlyWinCount: existingNightOnly.winCount,
      winCountMatchesExistingNightOnly:
        overallGroup.winCount === existingNightOnly.winCount,
      existingNightOnlyGrossSumPctPoints:
        existingNightOnly.gainPct.sumPctPoints,
      grossSumPctMatchesExistingNightOnly: close(
        overallGroup.grossSumPctPoints,
        existingNightOnly.gainPct.sumPctPoints,
      ),
      existingNightOnlyGapCount: existingNightOnly.gapThroughStop.count,
      gapCountMatchesExistingNightOnly:
        gapTrades.length === existingNightOnly.gapThroughStop.count,
      existingNightOnlyGapSumPctPoints:
        existingNightOnly.gapThroughStop.sumPctPoints,
      gapSumPctMatchesExistingNightOnly: close(
        gapGains.reduce((a, b) => a + b, 0),
        existingNightOnly.gapThroughStop.sumPctPoints,
      ),
      existingPointsGrossSumPoints: existingPoints.points.grossSum,
      grossSumPointsMatchesExistingPoints: close(
        grossSumPoints,
        existingPoints.points.grossSum,
      ),
      existingPointsNetSumPoints:
        existingPoints.points.netSumAfter4PointsCost,
      netSumPointsMatchesExistingPoints: close(
        overallGroup.netSumPoints,
        existingPoints.points.netSumAfter4PointsCost,
      ),
      existingPointsMaxDrawdownNetPoints:
        existingPoints.points.maxDrawdownNetAfter4PointsCost,
      maxDrawdownNetMatchesExistingPoints: close(
        hasTrades ? bestDrawdown : null,
        existingPoints.points.maxDrawdownNetAfter4PointsCost,
      ),
    },
    notes: STRATEGY_60M_NIGHT_ONLY_ROBUSTNESS_NOTES,
  };
}

const STRATEGY_60M_ROBUSTNESS_NOTES =
  "strategy60mMa10ExitRobustness 為 strategy60mMa10Exit 版A（固定停損=進場根 MINMA、收盤跌破 MA10 出場、持倉跨日夜盤不重複進場）同一批交易的唯讀穩健性分解，不重跑不同口徑、不改策略。分組年份以進場 K 起始時間的 Asia/Taipei 年份為準（進場價為該根收盤）；分年代固定為 2011-2015、2016-2020、2021-2023、2024-2026，逐年固定列 2011..2026（無交易年份筆數 0、平均 null），落在固定年代/逐年範圍外的交易（若資料延伸至範圍外）計入 reconciliation.outsideEraTrades/outsideYearRangeTrades 且不併入任一組。每組報筆數、勝率（漲幅>0 占比）、毛平均 grossMeanPct、扣 0.03% 來回成本平均 netMeanAfterCostPct、毛總和 grossSumPctPoints（百分點）、組內最大回撤 maxDrawdownPctPoints（該組交易依交易順序累加漲幅%、起點 0 的最大峰谷回落，百分點；空組 null）。negativeNetYears 為逐年中扣成本平均<0 的年份。獲利集中度 concentration：全部交易依漲幅% 由大到小（同值以進場先後）取前 10/20 筆，報合計百分點與占毛總和比例 shareOfGrossSumPct（百分比，毛總和為 0 時 null）及逐筆明細；exTop10/exTop20 為去掉前 10/20 筆後其餘交易（維持原交易順序）的同組統計。跳空穿停損 gapThroughStop：停損出場中出場價<停損價者為跳空（等價於出場根 open<停損價，因出場價=min(停損價,open)），報筆數、占停損出場與占全部交易比例、平均/合計漲幅與最差 5 筆明細（含停損價、出場根 open、出場價低於停損價幅度 gapBelowStopPct）；nonGapStop 為停損出場中出場價=停損價者。進場盤別 entrySession 依進場 K 起始時間（Asia/Taipei）切分：日盤 08:45-13:40、夜盤 15:00-04:55（跨午夜同一盤），其餘時段歸 anomaly（訊號需與前一根同 session，異常時段每根自成 session 故理論上應為 0）。成本敏感度 costSensitivity：breakEvenCostPct=毛平均（每筆來回成本等於此值時淨平均為 0），rows 列成本 0.02%/0.03%/0.04% 時的淨平均與淨總和百分點。reconciliation 驗證分年代、逐年、進場盤別各組筆數與毛總和加總是否與版A總筆數/毛總和勾稽（總和容差 1e-9 百分點）。";

const ROBUSTNESS_ERAS: { label: string; startYear: number; endYear: number }[] = [
  { label: "2011-2015", startYear: 2011, endYear: 2015 },
  { label: "2016-2020", startYear: 2016, endYear: 2020 },
  { label: "2021-2023", startYear: 2021, endYear: 2023 },
  { label: "2024-2026", startYear: 2024, endYear: 2026 },
];
const ROBUSTNESS_YEAR_START = 2011;
const ROBUSTNESS_YEAR_END = 2026;

function robustnessGroup(
  trades: Strategy60mTrade[],
): Strategy60mRobustnessGroupStats {
  const gains = trades.map((t) => t.gainPct);
  const grossMean = mean(gains);
  let cumulative = 0;
  let peak = 0;
  let maxDrawdown: number | null = trades.length > 0 ? 0 : null;
  for (const gain of gains) {
    cumulative += gain;
    if (cumulative > peak) peak = cumulative;
    if (maxDrawdown !== null && peak - cumulative > maxDrawdown) {
      maxDrawdown = peak - cumulative;
    }
  }
  return {
    trades: trades.length,
    winRate: predicateShare(gains, (v) => v > 0),
    grossMeanPct: grossMean,
    netMeanAfterCostPct:
      grossMean === null ? null : grossMean - STRATEGY_60M_COST_PCT,
    grossSumPctPoints: gains.reduce((a, b) => a + b, 0),
    maxDrawdownPctPoints: maxDrawdown,
  };
}

function robustnessTradeDetail(
  trade: Strategy60mTrade,
): Strategy60mRobustnessTradeDetail {
  return {
    entryTime: { epochSec: trade.entryTs / 1000, taipei: formatTaipei(trade.entryTs) },
    exitTime: { epochSec: trade.exitTs / 1000, taipei: formatTaipei(trade.exitTs) },
    entryPrice: trade.entryPrice,
    exitPrice: trade.exitPrice,
    gainPct: trade.gainPct,
    exitReason: trade.reason,
  };
}

/**
 * Robustness breakdown of variant A over a continuous 60m bar
 * sequence ordered oldest to newest: re-simulates variant A
 * exactly as computeStrategy60mMa10ExitStats does and aggregates
 * the identical trades. Pure and read-only.
 */
export function computeStrategy60mMa10ExitRobustness(
  bars60m: CrossUpBar[],
): Strategy60mMa10ExitRobustnessStats {
  const closes = bars60m.map((b) => b.c);
  const trades = simulateStrategy60mMa10Exit(
    bars60m,
    maxMaSeries(closes),
    minMaSeries(closes),
    ma10Series(closes),
    assignSessions(bars60m, false).ids,
    "entryMinMa",
  );
  const entryYearOf = (t: Strategy60mTrade): number =>
    Number(taipeiDateAndMinute(t.entryTs).date.slice(0, 4));
  const overall = robustnessGroup(trades);
  const grossSum = overall.grossSumPctPoints;

  const eras = ROBUSTNESS_ERAS.map((era) => ({
    label: era.label,
    startYear: era.startYear,
    endYear: era.endYear,
    ...robustnessGroup(
      trades.filter((t) => {
        const y = entryYearOf(t);
        return y >= era.startYear && y <= era.endYear;
      }),
    ),
  }));
  const years: Strategy60mRobustnessYearStats[] = [];
  for (let y = ROBUSTNESS_YEAR_START; y <= ROBUSTNESS_YEAR_END; y++) {
    const group = robustnessGroup(trades.filter((t) => entryYearOf(t) === y));
    years.push({
      year: y,
      ...group,
      netMeanNegative:
        group.netMeanAfterCostPct !== null && group.netMeanAfterCostPct < 0,
    });
  }

  const ranked = [...trades].sort(
    (a, b) => b.gainPct - a.gainPct || a.entryIndex - b.entryIndex,
  );
  const topSlice = (n: number) => {
    const top = ranked.slice(0, n);
    const sum = top.reduce((a, t) => a + t.gainPct, 0);
    return {
      count: top.length,
      sumPctPoints: sum,
      shareOfGrossSumPct: grossSum === 0 ? null : (sum / grossSum) * 100,
      trades: top.map(robustnessTradeDetail),
    };
  };
  const exTop = (n: number) => {
    const dropped = new Set(ranked.slice(0, n).map((t) => t.entryIndex));
    return robustnessGroup(trades.filter((t) => !dropped.has(t.entryIndex)));
  };

  const stopTrades = trades.filter((t) => t.reason === "stopLoss");
  const gapTrades = stopTrades.filter(
    (t) => t.stopPrice !== null && t.exitPrice < t.stopPrice,
  );
  const nonGapTrades = stopTrades.filter(
    (t) => !(t.stopPrice !== null && t.exitPrice < t.stopPrice),
  );
  const gapGains = gapTrades.map((t) => t.gainPct);
  const nonGapGains = nonGapTrades.map((t) => t.gainPct);

  const bySession = (kind: SessionKind) =>
    robustnessGroup(
      trades.filter((t) => sessionKeyOf(t.entryTs).kind === kind),
    );
  const entrySession = {
    day: bySession("day"),
    night: bySession("night"),
    anomaly: bySession("anomaly"),
  };

  const eraTrades = eras.reduce((a, e) => a + e.trades, 0);
  const eraGrossSum = eras.reduce((a, e) => a + e.grossSumPctPoints, 0);
  const yearTrades = years.reduce((a, y) => a + y.trades, 0);
  const yearGrossSum = years.reduce((a, y) => a + y.grossSumPctPoints, 0);
  const sessionGroups = [entrySession.day, entrySession.night, entrySession.anomaly];
  const sessionTrades = sessionGroups.reduce((a, g) => a + g.trades, 0);
  const sessionGrossSum = sessionGroups.reduce(
    (a, g) => a + g.grossSumPctPoints,
    0,
  );
  const matches = (count: number, sum: number) =>
    count === trades.length && Math.abs(sum - grossSum) < 1e-9;

  return {
    variant: "A",
    label: "版A 停損=進場根MINMA",
    costPct: STRATEGY_60M_COST_PCT,
    overall,
    eras,
    years,
    negativeNetYears: years.filter((y) => y.netMeanNegative).map((y) => y.year),
    concentration: {
      grossSumPctPoints: grossSum,
      top10: topSlice(10),
      top20: topSlice(20),
      exTop10: exTop(10),
      exTop20: exTop(20),
    },
    gapThroughStop: {
      stopLossTrades: stopTrades.length,
      gap: {
        count: gapTrades.length,
        shareOfStopLoss: reasonShare(gapTrades.length, stopTrades.length),
        shareOfAllTrades: reasonShare(gapTrades.length, trades.length),
        meanGainPct: mean(gapGains),
        sumPctPoints: gapGains.reduce((a, b) => a + b, 0),
        worstTrades: [...gapTrades]
          .sort((a, b) => a.gainPct - b.gainPct || a.entryIndex - b.entryIndex)
          .slice(0, 5)
          .map((t) => ({
            ...robustnessTradeDetail(t),
            stopPrice: t.stopPrice ?? t.exitPrice,
            exitOpen: t.exitOpen,
            gapBelowStopPct:
              t.stopPrice === null || t.stopPrice === 0
                ? 0
                : (t.exitPrice / t.stopPrice - 1) * 100,
          })),
      },
      nonGapStop: {
        count: nonGapTrades.length,
        shareOfStopLoss: reasonShare(nonGapTrades.length, stopTrades.length),
        meanGainPct: mean(nonGapGains),
        sumPctPoints: nonGapGains.reduce((a, b) => a + b, 0),
      },
    },
    entrySession,
    costSensitivity: {
      breakEvenCostPct: overall.grossMeanPct,
      rows: [0.02, 0.03, 0.04].map((costPct) => ({
        costPct,
        netMeanPct:
          overall.grossMeanPct === null
            ? null
            : overall.grossMeanPct - costPct,
        netSumPctPoints: grossSum - costPct * trades.length,
      })),
    },
    reconciliation: {
      totalTrades: trades.length,
      grossSumPctPoints: grossSum,
      eraTrades,
      eraGrossSumPctPoints: eraGrossSum,
      outsideEraTrades: trades.length - eraTrades,
      erasMatchTotal: matches(eraTrades, eraGrossSum),
      yearTrades,
      yearGrossSumPctPoints: yearGrossSum,
      outsideYearRangeTrades: trades.length - yearTrades,
      yearsMatchTotal: matches(yearTrades, yearGrossSum),
      entrySessionTrades: sessionTrades,
      entrySessionGrossSumPctPoints: sessionGrossSum,
      entrySessionMatchesTotal: matches(sessionTrades, sessionGrossSum),
    },
    notes: STRATEGY_60M_ROBUSTNESS_NOTES,
  };
}

/**
 * Duration distribution over a continuous 60m bar sequence ordered
 * oldest to newest, under exactly the 5m caliber (see the module
 * header). Pure and read-only.
 */
export function computeCrossUpDuration60mStats(
  bars60m: CrossUpBar[],
): Duration60mStats {
  const maxMa = maxMaSeries(bars60m.map((b) => b.c));
  const assignment = assignSessions(bars60m, false);
  const scan = scanEvents(bars60m, maxMa, assignment.ids);
  const durations = scan.completed.map((e) => e.durationBars);
  const durationsSorted = sortedCopy(durations);
  const firstBar = bars60m[0];
  const lastBar = bars60m[bars60m.length - 1];
  return {
    coverage: {
      barCount: bars60m.length,
      firstBar: firstBar ? barTime(firstBar) : null,
      lastBar: lastBar ? barTime(lastBar) : null,
    },
    sessionValidation: buildSessionValidation(
      assignment,
      SESSION_CLASSIFICATION_60M,
    ),
    signals: scan.signals,
    completedCount: scan.completed.length,
    trueBreakdowns: scan.trueBreakdowns,
    trueBreakdownShare: reasonShare(scan.trueBreakdowns, scan.signals),
    forcedBreakdowns: scan.forcedBreakdowns,
    forcedBreakdownShare: reasonShare(scan.forcedBreakdowns, scan.signals),
    excludedCrossSessionSignals: scan.excludedCrossSessionSignals,
    censored: scan.signals - scan.completed.length,
    durationBars: {
      mean: mean(durations),
      median: percentileType7(durationsSorted, 0.5),
      p25: percentileType7(durationsSorted, 0.25),
      p75: percentileType7(durationsSorted, 0.75),
      p90: percentileType7(durationsSorted, 0.9),
      max: durationsSorted[durationsSorted.length - 1] ?? null,
      bins: binShares(durations, DURATION_BINS),
    },
    durationExact: durationExactStats(durations),
  };
}

/**
 * Full cross-up statistics over a continuous 5m bar sequence ordered
 * oldest to newest, with session-forced breakdowns, plus the
 * same-caliber 60m duration distribution when 60m bars are given.
 * Pure and read-only.
 */
export function computeCrossUpStats(
  bars: CrossUpBar[],
  bars60m: CrossUpBar[] = [],
  bars1d: CrossUpBar[] = [],
): CrossUpStats {
  const maxMa = maxMaSeries(bars.map((b) => b.c));
  const assignment = assignSessions(bars, false);
  const main = scanEvents(bars, maxMa, assignment.ids);
  const midnightAssignment = assignSessions(bars, true);
  const midnight = scanEvents(bars, maxMa, midnightAssignment.ids);

  const durations = main.completed.map((e) => e.durationBars);
  const gains = main.completed.map((e) => e.gainPct);
  const durationsSorted = sortedCopy(durations);
  const gainsSorted = sortedCopy(gains);
  const exitGains = main.completed.map((e) => e.exitCloseGainPct);
  const exitGainsSorted = sortedCopy(exitGains);
  const specific = specificEvent(bars, maxMa, assignment.ids, main);
  const endKindGroup = (kind: BreakdownKind) => {
    const groupGains = main.completed
      .filter((e) => e.endKind === kind)
      .map((e) => e.exitCloseGainPct);
    return {
      count: groupGains.length,
      gainPctMedian: percentileType7(sortedCopy(groupGains), 0.5),
      gainPctMean: mean(groupGains),
      positive: predicateShare(groupGains, (v) => v > 0),
    };
  };
  const midnightDurations = midnight.completed.map((e) => e.durationBars);
  const midnightGainsSorted = sortedCopy(midnight.completed.map((e) => e.gainPct));

  // Extremes keep the first occurrence on ties.
  let maxDurationEvent: CompletedEvent | null = null;
  let maxGainEvent: CompletedEvent | null = null;
  for (const event of main.completed) {
    if (!maxDurationEvent || event.durationBars > maxDurationEvent.durationBars) {
      maxDurationEvent = event;
    }
    if (!maxGainEvent || event.gainPct > maxGainEvent.gainPct) {
      maxGainEvent = event;
    }
  }

  const firstBar = bars[0];
  const lastBar = bars[bars.length - 1];
  const previous60m = previous60mStats(bars, bars60m, main);

  return {
    coverage: {
      barCount: bars.length,
      firstBar: firstBar ? barTime(firstBar) : null,
      lastBar: lastBar ? barTime(lastBar) : null,
    },
    sessionValidation: buildSessionValidation(
      assignment,
      SESSION_CLASSIFICATION_5M,
    ),
    signals: main.signals,
    completedCount: main.completed.length,
    trueBreakdowns: main.trueBreakdowns,
    forcedBreakdowns: main.forcedBreakdowns,
    excludedCrossSessionSignals: main.excludedCrossSessionSignals,
    censored: main.signals - main.completed.length,
    durationBars: {
      mean: mean(durations),
      median: percentileType7(durationsSorted, 0.5),
      p25: percentileType7(durationsSorted, 0.25),
      p75: percentileType7(durationsSorted, 0.75),
      p90: percentileType7(durationsSorted, 0.9),
      max: durationsSorted[durationsSorted.length - 1] ?? null,
      bins: binShares(durations, DURATION_BINS),
    },
    gainPct: {
      mean: mean(gains),
      median: percentileType7(gainsSorted, 0.5),
      p25: percentileType7(gainsSorted, 0.25),
      p75: percentileType7(gainsSorted, 0.75),
      p90: percentileType7(gainsSorted, 0.9),
      p95: percentileType7(gainsSorted, 0.95),
      max: gainsSorted[gainsSorted.length - 1] ?? null,
      bins: binShares(gains, GAIN_BINS),
      atLeast0_5Pct: thresholdShare(gains, 0.5),
      atLeast1Pct: thresholdShare(gains, 1),
    },
    durationGainBins: DURATION_GAIN_BINS.map((bin) => {
      const binGains = main.completed
        .filter((e) => e.durationBars >= bin.min && e.durationBars < bin.max)
        .map((e) => e.gainPct);
      return {
        label: bin.label,
        count: binGains.length,
        gainPctMedian: percentileType7(sortedCopy(binGains), 0.5),
        gainPctMean: mean(binGains),
      };
    }),
    exitCloseGainPct: {
      mean: mean(exitGains),
      median: percentileType7(exitGainsSorted, 0.5),
      p10: percentileType7(exitGainsSorted, 0.1),
      p25: percentileType7(exitGainsSorted, 0.25),
      p75: percentileType7(exitGainsSorted, 0.75),
      p90: percentileType7(exitGainsSorted, 0.9),
      p95: percentileType7(exitGainsSorted, 0.95),
      min: exitGainsSorted[0] ?? null,
      max: exitGainsSorted[exitGainsSorted.length - 1] ?? null,
      positive: predicateShare(exitGains, (v) => v > 0),
      zero: predicateShare(exitGains, (v) => v === 0),
      negative: predicateShare(exitGains, (v) => v < 0),
      bins: binShares(exitGains, EXIT_GAIN_BINS),
      atLeast0_5Pct: thresholdShare(exitGains, 0.5),
      durationBins: DURATION_GAIN_BINS.map((bin) => {
        const binGains = main.completed
          .filter((e) => e.durationBars >= bin.min && e.durationBars < bin.max)
          .map((e) => e.exitCloseGainPct);
        return {
          label: bin.label,
          count: binGains.length,
          gainPctMedian: percentileType7(sortedCopy(binGains), 0.5),
          gainPctMean: mean(binGains),
          positive: predicateShare(binGains, (v) => v > 0),
        };
      }),
      byEndKind: {
        trueBreakdown: endKindGroup("trueBreakdown"),
        forcedBreakdown: endKindGroup("forcedBreakdown"),
      },
      specificEvent: {
        requestedTime: specific.requestedTime,
        isSignal: specific.isSignal,
        gainPct: specific.exitCloseGainPct,
        endKind: specific.endKind,
        endTime: specific.endTime,
      },
    },
    delayedEntry: delayedEntryStats(bars, main),
    trailingExit: trailingExitStats(bars, maxMa, main),
    durationExact: durationExactStats(durations),
    duration60m: computeCrossUpDuration60mStats(bars60m),
    nextBarBreak60m: computeNextBarBreak60mStats(bars60m),
    strategy60mMa10Exit: computeStrategy60mMa10ExitStats(bars60m),
    strategy60mMa10ExitRobustness:
      computeStrategy60mMa10ExitRobustness(bars60m),
    strategy60mMa10ExitCloseStop:
      computeStrategy60mMa10ExitCloseStopStats(bars60m),
    strategy60mMa10ExitVariants:
      computeStrategy60mMa10ExitVariantsStats(bars60m),
    strategy60mMa10ExitPoints:
      computeStrategy60mMa10ExitPointsStats(bars60m),
    strategy60mMa10ExitNightOnlyRobustness:
      computeStrategy60mMa10ExitNightOnlyRobustness(bars60m),
    strategy1dMa10Exit: computeStrategy1dMa10ExitStats(bars1d),
    capitalComparison: computeCapitalComparisonStats(bars1d),
    strategy1dLongShort: computeStrategy1dLongShortStats(bars1d),
    dailyExitSweep: computeDailyExitSweepStats(bars1d),
    prev60mLowerWickSupport: computePrev60mLowerWickSupportStats(
      bars60m,
      bars,
    ),
    filter60m: previous60m.filter60m,
    prev60mStrata: previous60m.prev60mStrata,
    filter60mMinma: previous60m.filter60mMinma,
    filter60mBands: previous60m.filter60mBands,
    correlation: {
      pearson: pearson(durations, gains),
      spearman: spearman(durations, gains),
    },
    specificEvent: specific,
    sensitivity: {
      midnightSplit: {
        signals: midnight.signals,
        trueBreakdowns: midnight.trueBreakdowns,
        forcedBreakdowns: midnight.forcedBreakdowns,
        excludedCrossSessionSignals: midnight.excludedCrossSessionSignals,
        censored: midnight.signals - midnight.completed.length,
        durationBarsMedian: percentileType7(sortedCopy(midnightDurations), 0.5),
        durationBarsMean: mean(midnightDurations),
        gainPctMedian: percentileType7(midnightGainsSorted, 0.5),
      },
    },
    extremes: {
      maxDuration: maxDurationEvent ? toExtreme(bars, maxDurationEvent) : null,
      maxGainPct: maxGainEvent ? toExtreme(bars, maxGainEvent) : null,
    },
    indicatorSegmentBehavior: INDICATOR_SEGMENT_BEHAVIOR,
    method: {
      sequence:
        "全期 bars_5m 依 s 由舊到新連續計算，跨交易日/跨夜盤日盤 MA 不重置；MA5/MA10/MA20 用 5 分 K 收盤價，MAXMA=max(MA5,MA10,MA20)，每根 K 用含當根收盤的當根 MAXMA，暖身 20 根（MAXMA 首值在第 20 根）。",
      session:
        "盤別切分依 bar 起始時間（Asia/Taipei）：日盤 08:45-13:40（D+當日日期）、夜盤 15:00-04:55 跨午夜同一盤（晚間 N+當日日期、凌晨 N+前一日日期）；日盤→夜盤、夜盤→次日日盤、週末/假日等任何 session 邊界都強制結束。異常時段 bar 自成 session；同一夜盤因休市重複存入的複本（時間倒退）各自為獨立 session 實例。",
      signal:
        "訊號 K i 需 i 與 i-1 的 MAXMA 皆已定義、close_i>MAXMA_i 且 close_{i-1}<MAXMA_{i-1}（皆嚴格），且 i-1 與 i 同一 session；session 第一根不能是訊號，符合價格條件但跨 session 者計入 excludedCrossSessionSignals。",
      break:
        "真跌破：訊號後同一 session 內第一根 close_j<MAXMA_j（嚴格；等於不算跌破）。同 session 內未跌破則在 session 結束強制跌破：j 為下一 session 第一根索引（虛擬跌破 K），資料結尾 j 為總根數。經歷根數=j-i（訊號在 session 最後一根時為 1）；所有訊號皆完成，censored 恆為 0。",
      gainPct:
        "區間最高價為訊號 K i 到跌破前一根 j-1（含訊號 K 與 session 最後一根）high 最大值，漲幅%=(區間最高價/close_i-1)*100。",
      exitCloseGainPct:
        "第二變體 exitCloseGainPct：訊號、session、跌破與經歷根數與第一份完全相同，漲幅%改用跌破那一根的收盤價=(close_跌破/close_i-1)*100，可為負；真跌破用第一根 close<MAXMA 那根的收盤，強制跌破用該 session 最後一根 K 的收盤（不是下一 session 第一根），訊號就在 session 最後一根時漲幅為 0%。分箱左閉右開，0 落入 0~0.1 箱，另以 positive/zero/negative 呈現正、零、負比例。",
      delayedEntry:
        "延遲進場（撐住確認）變體 delayedEntry：對延遲 d=0..5，訊號 K 為 i，若 i..i+d 每一根都在同一 session 且收盤皆未跌破 MAXMA（無 close<MAXMA；等於 MAXMA 不算跌破，訊號根本身 close>MAXMA），則在 i+d 收盤進場；等價條件為經歷根數>d。d=0 即訊號收盤進場，出場漲幅與 exitCloseGainPct 完全相同。出場為進場後第一根 close<MAXMA 的收盤，同 session 未跌破則用 session 最後一根收盤強制出場（進場即盤尾時漲幅 0，計入 entryAtSessionEndCount）；出場漲幅%=(出場收盤/進場收盤-1)*100，正值/零/≥0.5%/≤-0.5% 比例以保留筆數為分母，retainedSharePct 以原始訊號數為分母。每原始訊號平均貢獻 contributionPerOriginalSignalPctPoints=該 d 保留筆出場漲幅總和（百分點）/原始訊號數，僅作過濾取捨對照，非組合報酬（訊號可重疊、未扣成本/滑價）。進場後區間最高漲幅 ceilingGainPct=(進場後至跌破前一根的最高價/進場收盤-1)*100：不含進場 K 自身 high，真跌破時不含跌破 K 的 high，強制出場時含 session 最後一根 high；無後續 K（進場即跌破前一根或盤尾）時為 0，後續 high 全低於進場價時可為負。",
      trailingExit:
        "移動停利出場變體 trailingExit：全部訊號各自獨立成一筆 episode（允許時間重疊、不做部位互斥），訊號 K 收盤進場、不等確認。peak 初始=進場價（不計訊號 K 的 high），停利價=peak*(1-d)，d 掃描 0.05%/0.10%/0.15%/0.20%/0.30%/0.50%。保守口徑逐根檢查訊號後同 session 每一根 K：先用前一根為止的 peak 算停利價，本根 low<=停利價即出場、出場價=min(停利價,本根 open)（跳空跌破停利價用 open）；未觸發才用本根 high 更新 peak，同根先衝高再回落不算觸發。變體 A 純移動停利（不看 MAXMA 跌破，收盤跌破也抱到移動停利觸發或盤尾，exitReasons.maxmaBreak 為 null）；變體 B 移動停利與收盤跌破 MAXMA（close<MAXMA 那根收盤出場）先到先出，同根先判移動停利盤中觸發、未觸發才判收盤跌破，session 最後一根收盤跌破 MAXMA 計為 maxmaBreak。同 session 未觸發到 session 最後一根收盤強制出場（sessionForced，不跨日夜盤）；訊號在 session 最後一根漲幅 0%、持有 0 根。持有根數=出場 K 索引-訊號 K 索引。漲幅%=(出場價/進場價-1)*100 毛報酬，netMeanAfterCostPct 為平均扣 0.03% 來回成本後淨平均；正值/≥0.5%/出場原因占比與分箱（與 exitCloseGainPct 相同分箱、左閉右開）分母為訊號數。樂觀敏感度 optimisticSensitivity 對兩變體全部 d 計算：同根先用本根 high 更新 peak 再用新停利價檢查本根 low，出場價為新停利價、但 open 已跳空跌破舊停利價時用 open（詳 exitPriceLogic）。",
      durationExact:
        "經歷根數逐根精確分布 durationExact：與 durationBars 分箱同一批 session 強制跌破事件（經歷根數=j-i，j 為真跌破 K 或下一 session 第一根索引、訊號在 session 最後一根為 1），逐根列出 1..最大經歷根數每一根的計數、占比 sharePct 與累計計數/累計占比 cumulativeSharePct，分母為訊號總數；逐根加總=訊號數，且與 durationBars 分箱勾稽一致。",
      duration60m:
        "60 分 K 經歷根數分布 duration60m：與 5 分 K 完全相同口徑，只是換成全期 bars_60m 連續序列。MA5/MA10/MA20 用 60 分 K 收盤價、MAXMA=max(MA5,MA10,MA20)、每根用含當根收盤的當根 MAXMA、暖身 20 根、MA 跨交易日/跨日夜盤不重置。訊號 K i 需 close_i>MAXMA_i 且 close_{i-1}<MAXMA_{i-1}（皆嚴格）且 i-1 與 i 同一 session（session 首根不算訊號，跨 session 符合價格條件者計入 duration60m.excludedCrossSessionSignals）。跌破為同 session 內其後第一根 close_j<MAXMA_j（真跌破 trueBreakdowns）；同 session 未跌破則在 session 結束強制跌破（forcedBreakdowns，j 為下一 session 第一根索引、資料結尾 j 為總根數，訊號在 session 最後一根時經歷=1）；經歷根數=j-i（下一根跌破=1），censored 恆為 0。Session 切分與 5 分 K 相同窗口（日盤 08:45-13:40、完整日盤 5 根起始 08:45/09:45/10:45/11:45/12:45；夜盤 15:00-04:55 跨午夜同一盤、完整夜盤 14 根起始 15:00 至次日 04:00 每小時一根，2017-05-15 前無夜盤；異常時段 bar 自成 session；休市重複存入的夜盤複本各自為獨立 session 實例，見 duration60m.sessionValidation）。回傳覆蓋根數與起訖時間、session 驗證（總數/日夜盤數/每 session 根數 min/中位/max/異常 bar 數/重複複本數）、訊號總數、真/強制跌破計數與占比、經歷根數平均/中位數/P25/P75/P90/最大值與分箱、逐根精確分布 duration60m.durationExact（1..最大值每根計數/占比/累計占比，分母為訊號總數）。",
      nextBarBreak60m: NEXT_BAR_BREAK_60M_NOTES,
      strategy60mMa10Exit: STRATEGY_60M_MA10_EXIT_NOTES,
      strategy60mMa10ExitRobustness: STRATEGY_60M_ROBUSTNESS_NOTES,
      strategy60mMa10ExitCloseStop: STRATEGY_60M_CLOSE_STOP_NOTES,
      strategy60mMa10ExitVariants: STRATEGY_60M_VARIANTS_NOTES,
      strategy60mMa10ExitPoints: STRATEGY_60M_POINTS_NOTES,
      strategy60mMa10ExitNightOnlyRobustness:
        STRATEGY_60M_NIGHT_ONLY_ROBUSTNESS_NOTES,
      strategy1dMa10Exit: STRATEGY_1D_MA10_EXIT_NOTES,
      capitalComparison: CAPITAL_COMPARISON_NOTES,
      strategy1dLongShort: STRATEGY_1D_LONG_SHORT_NOTES,
      dailyExitSweep: DAILY_EXIT_SWEEP_NOTES,
      prev60mLowerWickSupport: PREV_60M_LOWER_WICK_SUPPORT_NOTES,
      filter60m:
        "5 分 K 進場加前一根 60K 過濾 filter60m：5 分 K 訊號、session、跌破與經歷根數與主結果完全相同，額外要求前一根已完成 60 分 K 收盤>該根 MAXMA60（嚴格；MAXMA60=max(MA5,MA10,MA20)，MA 用 60 分 K 收盤、含當根收盤、暖身 20 根、全期連續不重置）。「前一根 60K」為訊號 5 分 K 所屬 60 分 K 區間的前一根（已完成、進場當下已知，不用正在形成的所屬區間那根）：例訊號在 09:45-10:45 區間內前一根為 08:45 那根、訊號在 10:45-10:50 前一根為 09:45 那根；訊號在每盤第一個 60K 區間時前一根為上一 session 最後一根，主口徑允許。對齊方式 alignment.mode：資料帶 bucket key s（s=epochDay(交易日)*1140+session 分鐘 offset，1140 可被 60 整除）時以 s 對齊（所屬區間 bucket=floor(s5/60)*60、前一根為 60 分 K 序列中該區間的前一根，所屬區間缺根時為 bucket 之前最後一根；休市重複夜盤複本因交易日不同而各自獨立），無 s 時以時間戳對齊（所屬區間為 [ts60, ts60+60分) 包含訊號起始時間者）；並以時間戳驗證所屬區間包含訊號起始（containingIntervalContainsSignalCount/MismatchCount）、前一根區間結束不晚於訊號起始（previousIntervalEndsAtOrBeforeSignalStartCount，複本訊號的前一根為原夜盤最後一根、牆鐘時間反而在訊號之後，計入 previousIntervalNotBeforeSignalCount）、前一根是否緊鄰前一 bucket 或更早（previousIsImmediatePrecedingBucketCount/EarlierBucketCount，盤首訊號跨 session 與缺根皆為更早）、前一根與所屬區間同/跨 session 實例數。前一根 60K 不存在或 MAXMA60 暖身不足 20 根者計 warmupExcludedCount（視為不過濾、不計入 filteredOut）；retained（條件成立）+filteredOut（MAXMA60 已定義但收盤<=MAXMA60）+warmupExcludedCount=原始訊號數，notRetainedCount=filteredOut+warmupExcluded。各組回傳訊號數與占原始訊號比例、真/強制跌破計數占比（分母為該組訊號數）、經歷根數平均/中位數/P25/P75/P90/最大與逐根分布（1-10 根逐根、11 根以上合併，含累計占比）、區間最高漲幅%（訊號 K 到跌破前一根最高價/訊號收盤-1）平均/中位數/P75/P90/≥0.5%/≥1% 比例、跌破收盤漲幅%（跌破 K 收盤/訊號收盤-1，強制用盤尾最後一根收盤）平均/中位數/P25/P75/P90/正值/≥0.5% 比例。敏感度 sameSession：保留且前一根 60K 與所屬區間同一 session 實例（盤首區間訊號被排除）；twoConsecutive：保留且再前一根 60K（序列中前一根的前一根）收盤也>其 MAXMA60。百分位 type7，未扣交易成本/滑價。",
      percentile: "百分位數（含中位數）用線性插值 type7。",
      binShareDenominator: "分箱占比與門檻比例的分母為已完成訊號數（= signals，因強制跌破使所有訊號皆完成）；share 為 0-1 比例，sharePct 為百分比。",
    },
  };
}
