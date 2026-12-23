// Command loadgen runs simulated lockstep clients against a Faultline relay
// over real WebSockets to benchmark capacity and network-impairment resilience
// (ADR-0025).
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

func main() {
	var (
		addr      = flag.String("addr", "", "relay WebSocket URL (e.g. ws://127.0.0.1:8080/ws)")
		inProcess = flag.Bool("inprocess", false, "start an embedded relay in-process")
		matches   = flag.Int("matches", defaultMatches, "number of concurrent matches")
		players   = flag.Int("players", defaultPlayers, "players per match (2..6)")
		duration  = flag.Duration("duration", defaultDuration, "run duration")
		cmdRate   = flag.Float64("cmd-rate", defaultCmdRateHz, "commands sent per second per client")
		delayMs   = flag.Float64("delay-ms", 0, "in-process one-way impairment delay in ms")
		jitterMs  = flag.Float64("jitter-ms", 0, "in-process impairment jitter (+/- ms)")
		dropPct   = flag.Float64("drop-pct", 0, "uplink submit drop percentage (0..100)")
		maxP99Ms  = flag.Float64("max-p99-ms", defaultMaxP99Ms, "maximum allowed turn latency p99 in ms")
		maxGapMs  = flag.Float64("max-gap-ms", defaultMaxGapMs, "maximum allowed inter-turn gap in ms")
		longGapMs = flag.Float64("long-gap-ms", 0, "count inter-turn gaps above this many ms against -max-long-gaps (0 = off)")
		longGaps  = flag.Int("max-long-gaps", 0, "long gaps allowed across all clients when -long-gap-ms is set")
		maxDelay  = flag.Int("max-input-delay", 0, "maximum allowed input delay in ticks (0 = off)")
		asJSON    = flag.Bool("json", false, "print report as JSON")
	)
	flag.Parse()

	cfg := Config{
		Addr:        *addr,
		InProcess:   *inProcess,
		Matches:     *matches,
		Players:     *players,
		Duration:    *duration,
		CmdRateHz:   *cmdRate,
		Delay:       time.Duration(*delayMs * float64(time.Millisecond)),
		Jitter:      time.Duration(*jitterMs * float64(time.Millisecond)),
		DropPct:     *dropPct,
		MaxP99Ms:    *maxP99Ms,
		MaxGapMs:    *maxGapMs,
		LongGapMs:   *longGapMs,
		MaxLongGaps: *longGaps,
		MaxDelay:    *maxDelay,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	report, err := Run(ctx, cfg)
	if err != nil {
		fmt.Fprintf(os.Stderr, "loadgen: %v\n", err)
		os.Exit(1)
	}

	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		if err := enc.Encode(report); err != nil {
			fmt.Fprintf(os.Stderr, "loadgen: encode json: %v\n", err)
			os.Exit(1)
		}
	} else {
		printSummary(report)
	}

	if !report.Passed {
		os.Exit(1)
	}
}

func printSummary(r Report) {
	status := "PASS"
	if !r.Passed {
		status = "FAIL"
	}
	fmt.Printf("[%s] matches=%d players=%d dur=%.2fs turns=%d cmds=%d desyncs=%d errors=%d "+
		"p50=%.2fms p95=%.2fms p99=%.2fms maxGap=%.2fms longGaps=%d maxDelay=%d slip=%.2fms goroutines=%d heap=%.2fMB\n",
		status, r.Matches, r.PlayersPerMatch, r.DurationSec, r.TurnsReceived, r.CommandsSent,
		r.Desyncs, r.Errors, r.TurnLatencyP50Ms, r.TurnLatencyP95Ms, r.TurnLatencyP99Ms,
		r.MaxTurnGapMs, r.LongGaps, r.MaxInputDelay, r.ClockSlipMs, r.Goroutines, r.HeapMB)
	if len(r.Violations) > 0 {
		fmt.Printf("violations: %s\n", strings.Join(r.Violations, "; "))
	}
}
