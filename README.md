# Broad-Flow Momentum, Fast Exits

![make.fun bounty](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)
![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/adithyafarhan182-bot/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/rank.svg)
![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/adithyafarhan182-bot/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/reward.svg)

Entry for the make.fun bounty
[Two Dollars, One Replay: Paper Bots, Thirty Minutes](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b).
New to make.fun? Join with referral code `mgwpv082`:
https://make.fun/r/mgwpv082

A paper-trading bot for the pump.fun bonding-curve replay. It trades no real
money; the harness replays recorded chain data against 10 SOL of paper
capital, and the bot answers each batch with orders.

## Strategy

Most fresh bonding-curve coins die, and buying strength late is usually
exit liquidity for someone else. The core tier therefore buys only broad,
confirmed flow on a young coin: many distinct buyers in the last 90
seconds, buy volume several times sell volume, no single wallet dominating,
the creator not selling, price rising but not vertical and still near its
recent peak, and a real SOL reserve deep enough for a meaningful order
under the harness size cap. Size is the reserve cap (97% of it) up to
0.45 SOL, at most five positions, at most three entries per coin with a
cooldown, never averaging down.

Exits are fast because these moves fade fast: a 6% hard stop, a trailing
stop armed at +12% that leaves 7% below the peak, a 30% take-profit, a
flow-reversal and creator-exit check, a reserve-collapse check, and a
3-minute stale exit when nothing happens.

The guardrail asks for a round trip on at least 20 coins, which the strict
core tier alone may not reach in a six-hour window. A second, tiny tier
(0.011 SOL, moderate signal, tighter exits, never the same coin twice)
only trades when the distinct-coin pace falls behind, so meeting the bar
costs little and never takes the last slot from a core entry. New buys stop
30 minutes before the window ends and everything is sold before it closes.

Deterministic: no clock, environment, or randomness — time comes from the
events' own timestamps. `vendor/makefun-bot.ts` is the kit's SDK shim,
copied as the kit directs; `main.ts` is the strategy.
