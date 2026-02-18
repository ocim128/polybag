import { MetaController, MetaConfig, StrategyCandidate, MetaDecision } from "../src/engines/meta_controller.js";

// Mock computeMaxDrawdown since we can't easily mock imports in ESM without loaders
// But MetaController imports it. We will rely on real utils behavior if it works, 
// or simpler: MetaController constructor allows overriding state, but not internal helpers.
// However, the test should just run against the real class.

const MOCK_CONFIG: (Partial<MetaConfig> & { maxNewEntriesPerMarket?: number }) = {
    enabled: true,
    maxNewEntriesPerMarket: 1,
    globalBetPctCap: 0.05, // 5%
    heartbeatMaxMs: 1000,
    disagreementBlock: true,
    drawdownCooldown: { threshold: 0.1, marketsToSkip: 2 }
};

function msg(text: string, success: boolean): void {
    if (success) console.log(`  ✅ ${text}`);
    else console.error(`  ❌ ${text}`);
}

function assert(condition: boolean, text: string): boolean {
    if (condition) {
        msg(text, true);
        return true;
    } else {
        msg(text, false);
        return false;
    }
}

function runTests() {
    console.log("\n════════════════════════════════════════════════════════════");
    console.log("   META CONTROLLER TEST SUITE");
    console.log("════════════════════════════════════════════════════════════\n");

    let passed = 0;
    let total = 0;

    // Helper to create cand
    const mkCand = (
        id: string,
        action: "ENTER" | "NO_TRADE" | "PAUSE" | "LAG_ARB_ENTRY",
        betSize: number,
        bankroll: number,
        edge = 0.02,
        dd = 0,
        side: "UP" | "DOWN" = "UP"
    ): StrategyCandidate => ({
        strategyId: id,
        bankroll,
        result: {
            action,
            side,
            reason: "signal",
            mispricing: { netEdge: edge },
            sizing: { betSize }
        },
        bankrollHistory: [bankroll * (1 + dd), bankroll], // simplified history to force DD
        stats: { totalTrades: 10 }
    });

    const getDecision = (decisions: Map<string, MetaDecision>, id: string): MetaDecision => {
        const decision = decisions.get(id);
        if (!decision) {
            throw new Error(`Missing decision for ${id}`);
        }
        return decision;
    };

    // TEST 1: Heartbeat
    {
        console.log("─── Test 1: Heartbeat Blocking ───");
        const mc = new MetaController(MOCK_CONFIG);
        const c1 = mkCand("s1", "ENTER", 10, 1000);

        const d1 = mc.processCandidates([c1], { heartbeatLatencyMs: 1500, marketSlug: "m1" });
        total++;
        if (assert(getDecision(d1, "s1").action === "META_BLOCK", "Blocks on lag > 1000ms")) passed++;

        total++;
        if (assert(getDecision(d1, "s1").reason.includes("heartbeat"), "Reason mentions heartbeat")) passed++;

        total++;
        if (assert(getDecision(d1, "s1").original === c1.result, "Preserves original result")) passed++;

        const d2 = mc.processCandidates([c1], { heartbeatLatencyMs: 500, marketSlug: "m1" });
        total++;
        if (assert(getDecision(d2, "s1").action === "ENTER", "Allows on lag < 1000ms")) passed++;
    }

    // TEST 2: Drawdown Cooldown
    {
        console.log("\n─── Test 2: Drawdown Cooldown ───");
        const mc = new MetaController(MOCK_CONFIG);
        // 20% DD (1250 -> 1000) > 10% threshold
        const c1 = mkCand("s1", "ENTER", 10, 1000, 0.02, 0.25);

        // Market 1: Trigger cooldown
        const d1 = mc.processCandidates([c1], { marketIndex: 10, marketSlug: "m1" });
        total++;
        if (assert(getDecision(d1, "s1").action === "META_BLOCK", "Blocks on high drawdown")) passed++;

        // Check state: resume at 10 + 1 + 2 = 13
        total++;
        const cd = mc.state.cooldowns["s1"];
        if (assert(cd === 13, "Sets correct cooldown resume index (13)")) passed++;

        // Market 2 (Index 11): Should be blocked by cooldown
        const d2 = mc.processCandidates([c1], { marketIndex: 11, marketSlug: "m2" });
        total++;
        if (assert(getDecision(d2, "s1").action === "META_BLOCK", "Still blocked at index 11")) passed++;

        // Market 4 (Index 13): Should be allowed IF dd is acceptable
        const c_clean = mkCand("s1", "ENTER", 10, 1000, 0.02, 0.05); // 5% DD (ok)
        const d3 = mc.processCandidates([c_clean], { marketIndex: 13, marketSlug: "m4" });
        total++;
        if (assert(getDecision(d3, "s1").action === "ENTER", "Resumes at index 13")) passed++;
    }

    // TEST 3: Disagreement
    {
        console.log("\n─── Test 3: Disagreement Blocking ───");
        const mc = new MetaController(MOCK_CONFIG);
        const c1 = mkCand("s1", "ENTER", 10, 1000, 0.02, 0, "UP");
        const c2 = mkCand("s2", "ENTER", 10, 1000, 0.02, 0, "DOWN");

        const d = mc.processCandidates([c1, c2], { marketSlug: "m1" });
        total++;
        if (assert(getDecision(d, "s1").action === "META_BLOCK" && getDecision(d, "s2").action === "META_BLOCK", "Blocks both on conflict")) passed++;

        total++;
        if (assert(getDecision(d, "s1").reason.includes("disagreement"), "Reason mentions conflict")) passed++;
    }

    // TEST 4: Aggregate Risk Cap
    {
        console.log("\n─── Test 4: Aggregate Risk Cap ───");
        // Limit 1 new entry per market, but let's override config for this test to allow 2
        // So we can test cap aggregation of MULTIPLE winners.
        const config = { ...MOCK_CONFIG, maxNewEntriesPerMarket: 5, globalBetPctCap: 0.10 }; // 10% cap
        const mc = new MetaController(config);

        // Total Bankroll = 1000 + 1000 = 2000. Cap 10% = 200.
        // Strat 1 wants 150 (7.5% of 2000). OK.
        // Strat 2 wants 100 (5% of 2000). Total 250 > 200. Fail.

        // Priority: Edge. s1 edge 0.05, s2 edge 0.02. s1 should win.
        const c1 = mkCand("s1", "ENTER", 150, 1000, 0.05);
        const c2 = mkCand("s2", "ENTER", 100, 1000, 0.02);

        const d = mc.processCandidates([c1, c2], { marketSlug: "m1" });

        total++;
        if (assert(getDecision(d, "s1").action === "ENTER", "Strat 1 allowed (150 < 200)")) passed++;

        total++;
        if (assert(getDecision(d, "s2").action === "META_BLOCK", "Strat 2 blocked (250 > 200)")) passed++;

        total++;
        if (assert(getDecision(d, "s2").reason.includes("risk_budget_exhausted"), "Strat 2 reason correct")) passed++;
    }

    console.log("\n════════════════════════════════════════════════════════════");
    console.log(`RESULTS: ${passed}/${total} passed`);
    if (passed === total) {
        console.log("✅ ALL TESTS PASSED");
        process.exit(0);
    } else {
        console.log("❌ SOME TESTS FAILED");
        process.exit(1);
    }
}

runTests();

