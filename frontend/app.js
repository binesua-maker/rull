/* ══════════════════════════════════════════════════════════
   CRYPTO BREAKOUT SCREENER — Frontend Application
   С мульти-ТФ конфлюенцией
   ══════════════════════════════════════════════════════════ */

(function () {
    "use strict";

    const API_BASE = window.location.origin;
    const WS_URL = `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}/ws`;

    // ── State ──
    let currentInterval = "1h";
    let allData = {};
    let confluenceData = [];
    let soundEnabled = true;
    let futuresOnly = false;
    let ws = null;
    let reconnectTimer = null;
    let reconnectAttempts = 0;
    let livePrices = {};

    // ── DOM ──
    const $ = (id) => document.getElementById(id);
    const $statusDot     = $("statusDot");
    const $statusText    = $("statusText");
    const $statTotal     = $("statTotal");
    const $statBreakUp   = $("statBreakUp");
    const $statBreakDown = $("statBreakDown");
    const $statFake      = $("statFake");
    const $statPairs     = $("statPairs");
    const $statTime      = $("statTime");
    const $loading       = $("loadingState");
    const $empty         = $("emptyState");
    const $table         = $("signalsTable");
    const $tbody         = $("signalsBody");
    const $detailPanel   = $("detailPanel");
    const $settingsModal = $("settingsModal");

    // ══════════════════════════════════════════════
    //  SOUND SYSTEM
    // ══════════════════════════════════════════════

    let audioCtx = null;

    function getAudioContext() {
        if (!audioCtx) {
            audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        }
        return audioCtx;
    }

    function playNewSignalSound() {
        if (!soundEnabled) return;
        try {
            const ctx = getAudioContext();
            [523, 659, 784].forEach((freq, i) => {
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.frequency.value = freq;
                osc.type = "sine";
                const start = ctx.currentTime + i * 0.12;
                gain.gain.setValueAtTime(0.25, start);
                gain.gain.exponentialRampToValueAtTime(0.01, start + 0.1);
                osc.start(start);
                osc.stop(start + 0.1);
            });
        } catch (e) { /* ignore */ }
    }

    function playConfluenceSound() {
        if (!soundEnabled) return;
        try {
            const ctx = getAudioContext();
            [523, 659, 784, 1047].forEach((freq, i) => {
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.frequency.value = freq;
                osc.type = "triangle";
                const start = ctx.currentTime + i * 0.08;
                gain.gain.setValueAtTime(0.2, start);
                gain.gain.exponentialRampToValueAtTime(0.01, start + 0.3);
                osc.start(start);
                osc.stop(start + 0.3);
            });
        } catch (e) { /* ignore */ }
    }

    // ══════════════════════════════════════════════
    //  TOAST NOTIFICATIONS
    // ════��═════════════════════════════════════════

    function showToast(message, type) {
        type = type || "info";
        const container = $("toastContainer");
        if (!container) return;

        const toast = document.createElement("div");
        const colors = {
            success:    { bg: "var(--green-bg)",  border: "var(--green)" },
            error:      { bg: "var(--red-bg)",    border: "var(--red)" },
            warning:    { bg: "var(--yellow-bg)", border: "var(--yellow)" },
            info:       { bg: "var(--blue-bg)",   border: "var(--blue)" },
            signal:     { bg: "var(--green-bg)",  border: "var(--green)" },
            confluence: { bg: "rgba(188,140,255,0.15)", border: "var(--purple)" },
        };
        const c = colors[type] || colors.info;

        toast.style.cssText =
            "background:" + c.bg + ";" +
            "border:1px solid " + c.border + ";" +
            "color:var(--text-primary);" +
            "padding:12px 20px;" +
            "border-radius:8px;" +
            "font-size:13px;" +
            "pointer-events:auto;" +
            "max-width:380px;" +
            "box-shadow:0 4px 12px rgba(0,0,0,0.3);" +
            "animation:slideIn 0.3s ease;" +
            "cursor:pointer;";
        toast.textContent = message;
        toast.onclick = function () {
            if (container.contains(toast)) container.removeChild(toast);
        };

        container.appendChild(toast);

        setTimeout(function () {
            toast.style.opacity = "0";
            toast.style.transform = "translateX(100px)";
            toast.style.transition = "all 0.3s ease";
            setTimeout(function () {
                if (container.contains(toast)) container.removeChild(toast);
            }, 300);
        }, 5000);
    }

    // ══════════════════════════════════════════════
    //  WEBSOCKET
    // ══════════════════════════════════════════════

    function connectWS() {
        if (ws && ws.readyState === WebSocket.OPEN) return;
        ws = new WebSocket(WS_URL);

        ws.onopen = function () {
            setStatus("connected", "Live");
            reconnectAttempts = 0;
            showToast("✅ Подключено к серверу", "success");
        };

        ws.onmessage = function (event) {
            try {
                var msg = JSON.parse(event.data);

                if (msg.type === "scan_update") {
                    allData[msg.interval] = msg.data;
                    if (msg.total_scanned) $statPairs.textContent = msg.total_scanned;
                    if (msg.interval === currentInterval) renderTable();
                    if (msg.new_signals && msg.new_signals > 0) {
                        playNewSignalSound();
                        showToast("🎯 " + msg.new_signals + " новых сигналов [" + msg.interval + "]", "signal");
                    }
                }

                if (msg.type === "confluence_update") {
                    var prevCount = confluenceData.length;
                    confluenceData = msg.data || [];
                    if (msg.total_scanned) $statPairs.textContent = msg.total_scanned;
                    if (currentInterval === "multi") renderTable();
                    if (confluenceData.length > prevCount && prevCount > 0) {
                        playConfluenceSound();
                        showToast("🔥 " + confluenceData.length + " конфлюенций найдено!", "confluence");
                    }
                }

                if (msg.type === "price_update") {
                    livePrices = Object.assign({}, livePrices, msg.prices);
                    updateLivePrices();
                }
            } catch (e) {
                console.error("WS parse error:", e);
            }
        };

        ws.onclose = function () {
            setStatus("disconnected", "Reconnecting...");
            reconnectAttempts++;
            var delay = Math.min(3000 * reconnectAttempts, 30000);
            reconnectTimer = setTimeout(connectWS, delay);
        };

        ws.onerror = function () {
            ws.close();
        };
    }

    function setStatus(state, text) {
        $statusDot.style.background = state === "connected" ? "var(--green)" : "var(--red)";
        $statusText.textContent = text;
    }

    function forceScan() {
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
                type: "force_scan",
                interval: currentInterval,
                futures_only: futuresOnly,
            }));
            setStatus("connected", "Scanning...");
            showToast("🔄 Сканирование запущено...", "info");
        } else {
            if (currentInterval === "multi") {
                fetchConfluence();
            } else {
                fetchData(currentInterval);
            }
            showToast("🔄 Загрузка через REST...", "warning");
        }
    }

    // ══════════════════════════════════════════════
    //  LIVE PRICE UPDATES
    // ══════════════════════════════════════════════

    function updateLivePrices() {
        var rows = $tbody.querySelectorAll("tr[data-symbol]");
        rows.forEach(function (row) {
            var sym = row.dataset.symbol;
            if (livePrices[sym]) {
                var priceEl = row.querySelector(".live-price");
                if (priceEl) {
                    var oldP = parseFloat(priceEl.dataset.price || 0);
                    var newP = livePrices[sym];
                    priceEl.textContent = "$" + formatPrice(newP);
                    priceEl.dataset.price = newP;
                    if (oldP && oldP !== newP) {
                        priceEl.style.color = newP > oldP ? "var(--green)" : "var(--red)";
                        priceEl.style.transition = "color 0.3s";
                        setTimeout(function () {
                            priceEl.style.color = "var(--text-secondary)";
                        }, 1000);
                    }
                }
            }
        });
    }

    // ══════════════════════════════════════════════
    //  REST FALLBACK
    // ══════════════════════════════════════════════

    async function fetchData(interval) {
        try {
            var res = await fetch(API_BASE + "/api/scan?interval=" + interval + "&futures_only=" + futuresOnly);
            var json = await res.json();
            allData[interval] = json.data || [];
            if (json.total_scanned) $statPairs.textContent = json.total_scanned;
            if (interval === currentInterval) renderTable();
        } catch (e) {
            console.error("Fetch error:", e);
        }
    }

    async function fetchConfluence() {
        try {
            var res = await fetch(API_BASE + "/api/confluence?futures_only=" + futuresOnly);
            var json = await res.json();
            confluenceData = json.data || [];
            if (json.total_scanned) $statPairs.textContent = json.total_scanned;
            if (currentInterval === "multi") renderTable();
        } catch (e) {
            console.error("Confluence fetch error:", e);
        }
    }

    // ══════════════════════════════════════════════
    //  RENDER — ROUTER
    // ══════════════════════════════════════════════

    function renderTable() {
        if (currentInterval === "multi") {
            renderConfluenceTable();
        } else {
            renderNormalTable();
        }
        $statTime.textContent = new Date().toLocaleTimeString("ru-RU");
    }

    // ══════════════════════════════════════════════
    //  RENDER — NORMAL TABLE (single TF)
    // ══════════════════════════════════════════════

    function renderNormalTable() {
        var data = getFilteredData();
        updateStats(data);

        if (data.length === 0 && Object.keys(allData).length > 0) {
            $loading.style.display = "none";
            $table.style.display = "none";
            $empty.style.display = "block";
            return;
        }
        if (data.length === 0) return;

        $loading.style.display = "none";
        $empty.style.display = "none";
        $table.style.display = "table";

        // Заголовки обычного режима
        var thead = $table.querySelector("thead tr");
        thead.innerHTML =
            "<th>#</th>" +
            "<th>Пара</th>" +
            "<th>Сигнал</th>" +
            "<th>Уровень</th>" +
            "<th>Объём</th>" +
            "<th>24h %</th>" +
            "<th>Мини-график</th>" +
            "<th>Описание</th>";

        $tbody.innerHTML = "";

        data.forEach(function (item, idx) {
            var bestSignal = item.signals[0];
            var hasNew = item.signals.some(function (s) { return s.is_new; });
            var isFutures = item.is_futures;
            var row = document.createElement("tr");
            row.dataset.symbol = item.symbol;
            row.onclick = function () { openDetail(item); };
            if (hasNew) row.classList.add("new-signal");

            var futuresBadge = isFutures ? '<span class="futures-badge">FUTURES</span>' : "";
            var currentPrice = livePrices[item.symbol] || item.price;

            row.innerHTML =
                '<td style="color:var(--text-muted);font-size:12px;text-align:center">' + (idx + 1) + "</td>" +
                "<td>" +
                    '<div class="symbol-cell">' +
                        '<span class="symbol-name">' +
                            item.symbol.replace("USDT", "") +
                            '<span style="color:var(--text-muted)">/USDT</span> ' +
                            futuresBadge +
                        "</span>" +
                        '<span class="symbol-price live-price" data-price="' + currentPrice + '">$' + formatPrice(currentPrice) + "</span>" +
                    "</div>" +
                "</td>" +
                "<td>" + renderSignalBadge(bestSignal) + "</td>" +
                '<td style="font-family:monospace;font-size:13px">$' + formatPrice(bestSignal.level_price) + "</td>" +
                "<td>" + renderVolumeBar(bestSignal.volume_ratio) + "</td>" +
                '<td style="color:' + (item.change_pct >= 0 ? "var(--green)" : "var(--red)") + ';font-weight:600">' +
                    (item.change_pct >= 0 ? "+" : "") + item.change_pct.toFixed(2) + "%" +
                "</td>" +
                '<td><canvas class="mini-chart" data-symbol="' + item.symbol + '" width="120" height="40"></canvas></td>' +
                '<td style="font-size:12px;color:var(--text-secondary);max-width:200px">' + bestSignal.details + "</td>";

            $tbody.appendChild(row);
        });

        // Рисуем мини-графики
        data.forEach(function (item) {
            var canvas = document.querySelector('canvas[data-symbol="' + item.symbol + '"]');
            if (canvas && item.candles) {
                drawMiniChart(canvas, item.candles, item.levels);
            }
        });
    }

    // ══════════════════════════════════════════════
    //  RENDER — CONFLUENCE TABLE (multi TF)
    // ══════════════════════════════════════════════

    function renderConfluenceTable() {
        var data = confluenceData || [];

        // Фильтры
        var searchFilter = $("filterSearch").value.toUpperCase().trim();
        var dirFilter = $("filterDirection").value;

        if (futuresOnly) {
            data = data.filter(function (d) { return d.is_futures; });
        }
        if (searchFilter) {
            data = data.filter(function (d) { return d.symbol.includes(searchFilter); });
        }
        if (dirFilter === "long") {
            data = data.filter(function (d) { return d.confluence_direction === "LONG"; });
        } else if (dirFilter === "short") {
            data = data.filter(function (d) { return d.confluence_direction === "SHORT"; });
        }

        // Stats для мульти-режима
        $statTotal.textContent = data.length;
        var up = 0, down = 0, mixed = 0;
        data.forEach(function (d) {
            if (d.confluence_direction === "LONG") up++;
            else if (d.confluence_direction === "SHORT") down++;
            else mixed++;
        });
        $statBreakUp.textContent = up;
        $statBreakDown.textContent = down;
        $statFake.textContent = mixed;

        if (data.length === 0) {
            $loading.style.display = "none";
            $table.style.display = "none";
            $empty.style.display = "block";
            return;
        }

        $loading.style.display = "none";
        $empty.style.display = "none";
        $table.style.display = "table";

        // Заголовки конфлюенции
        var thead = $table.querySelector("thead tr");
        thead.innerHTML =
            "<th>#</th>" +
            "<th>Пара</th>" +
            "<th>Направление</th>" +
            "<th>Конфлюенция</th>" +
            "<th>Сила</th>" +
            "<th>Таймфреймы</th>" +
            "<th>Совп. уровни</th>" +
            "<th>Сигналы</th>";

        $tbody.innerHTML = "";

        data.forEach(function (item, idx) {
            var row = document.createElement("tr");
            row.dataset.symbol = item.symbol;
            row.onclick = function () { openConfluenceDetail(item); };
            row.classList.add("new-signal");

            var isFutures = item.is_futures;
            var futuresBadge = isFutures ? '<span class="futures-badge">FUTURES</span>' : "";
            var currentPrice = livePrices[item.symbol] || item.price;

            // Направление
            var dirMap = {
                LONG:    { cls: "breakout-up",   label: "⬆ LONG",  icon: "🟢" },
                SHORT:   { cls: "breakout-down",  label: "⬇ SHORT", icon: "🔴" },
                MIXED:   { cls: "fake-return",    label: "↔ MIXED", icon: "🟡" },
                NEUTRAL: { cls: "",               label: "— N/A",   icon: "⚪" },
            };
            var dir = dirMap[item.confluence_direction] || dirMap.NEUTRAL;

            // Бейджи ТФ
            var tfBadges = (item.active_timeframes || []).map(function (tf) {
                return '<span class="tf-badge">' + tf + "</span>";
            }).join(" ");

            // Огоньки конфлюенции
            var fires = "";
            for (var f = 0; f < Math.min(item.confluence_score, 3); f++) {
                fires += "🔥";
            }

            // Совпадающие уровни
            var matchLevels = (item.matching_levels || []).slice(0, 3);
            var levelsHtml = matchLevels.map(function (ml) {
                return '<span class="match-level" title="' + ml.timeframes.join(", ") + '">' +
                    formatPrice(ml.price) + " <small>(" + ml.tf_count + "TF)</small></span>";
            }).join(" ");
            if (!levelsHtml) levelsHtml = '<span style="color:var(--text-muted)">—</span>';

            // Сводка сигналов
            var sigSummary = (item.all_signals || []).slice(0, 6).map(function (s) {
                var emoji = s.signal === "BREAKOUT_UP" ? "🟢" :
                            s.signal === "BREAKOUT_DOWN" ? "🔴" : "🟡";
                return '<span title="' + s.details + '">' + emoji + s.timeframe + "</span>";
            }).join(" ");

            // Сила
            var score = item.strength_score;
            var scoreColor = score >= 40 ? "var(--green)" : score >= 25 ? "var(--yellow)" : "var(--blue)";
            var scorePct = Math.min(score / 50 * 100, 100);

            row.innerHTML =
                '<td style="color:var(--text-muted);font-size:12px;text-align:center">' + (idx + 1) + "</td>" +
                "<td>" +
                    '<div class="symbol-cell">' +
                        '<span class="symbol-name">' +
                            item.symbol.replace("USDT", "") +
                            '<span style="color:var(--text-muted)">/USDT</span> ' +
                            futuresBadge +
                        "</span>" +
                        '<span class="symbol-price live-price" data-price="' + currentPrice + '">$' + formatPrice(currentPrice) + "</span>" +
                    "</div>" +
                "</td>" +
                '<td><span class="signal-badge ' + dir.cls + '">' + dir.icon + " " + dir.label + "</span></td>" +
                '<td style="text-align:center;font-size:18px" title="Конфлюенция на ' + item.confluence_score + ' ТФ">' +
                    fires + ' <span style="font-size:13px;color:var(--text-secondary)">' + item.confluence_score + "/3</span>" +
                "</td>" +
                "<td>" +
                    '<div class="volume-bar-container">' +
                        '<div class="volume-bar" style="width:80px">' +
                            '<div class="volume-bar-fill" style="width:' + scorePct + "%;background:" + scoreColor + '"></div>' +
                        "</div>" +
                        '<span class="volume-text" style="color:' + scoreColor + '">' + score + "</span>" +
                    "</div>" +
                "</td>" +
                "<td>" + tfBadges + "</td>" +
                '<td style="font-family:monospace;font-size:12px">' + levelsHtml + "</td>" +
                '<td style="font-size:12px">' + sigSummary + "</td>";

            $tbody.appendChild(row);
        });
    }

    // ══════════════════════════════════════════════
    //  SIGNAL BADGE
    // ══════════════════════════════════════════════

    function renderSignalBadge(signal) {
        var map = {
            BREAKOUT_UP:   { cls: "breakout-up",   label: "⬆ Пробой",   icon: "🟢" },
            BREAKOUT_DOWN: { cls: "breakout-down",  label: "⬇ Пробой",   icon: "🔴" },
            FAKE_RETURN:   { cls: "fake-return",    label: "↩ Ложный",   icon: "🟡" },
            FAKE_PINBAR:   { cls: "fake-pinbar",    label: "📌 Пін-бар", icon: "🟡" },
        };
        var info = map[signal.signal] || { cls: "", label: signal.signal, icon: "⚪" };
        var newDot = signal.is_new
            ? '<span style="width:6px;height:6px;background:var(--green);border-radius:50%;display:inline-block;margin-right:2px;animation:pulse 1s infinite"></span>'
            : "";
        return '<span class="signal-badge ' + info.cls + '">' + newDot + info.icon + " " + info.label + "</span>";
    }

    // ══════════════════════════════════════════════
    //  VOLUME BAR
    // ══════════════════════════════════════════════

    function renderVolumeBar(ratio) {
        var pct = Math.min((ratio / 5) * 100, 100);
        var color = "var(--blue)";
        if (ratio >= 4) color = "var(--green)";
        else if (ratio >= 2.5) color = "var(--yellow)";
        return '<div class="volume-bar-container">' +
            '<div class="volume-bar">' +
                '<div class="volume-bar-fill" style="width:' + pct + "%;background:" + color + '"></div>' +
            "</div>" +
            '<span class="volume-text" style="color:' + color + '">' + ratio.toFixed(1) + "x</span>" +
            "</div>";
    }

    // ════════��═════════════════════════════════════
    //  STATS
    // ══════════════════════════════════════════════

    function updateStats(data) {
        var total = 0, up = 0, down = 0, fake = 0;
        data.forEach(function (item) {
            item.signals.forEach(function (s) {
                total++;
                if (s.signal === "BREAKOUT_UP") up++;
                else if (s.signal === "BREAKOUT_DOWN") down++;
                else fake++;
            });
        });
        $statTotal.textContent = total;
        $statBreakUp.textContent = up;
        $statBreakDown.textContent = down;
        $statFake.textContent = fake;
    }

    // ══════════════════════════════════════════════
    //  FILTERS
    // ══════════════════════════════════════════════

    function getFilteredData() {
        var data = allData[currentInterval] || [];
        var signalFilter = $("filterSignal").value;
        var volumeFilter = parseFloat($("filterVolume").value) || 0;
        var searchFilter = $("filterSearch").value.toUpperCase().trim();
        var sortBy = $("filterSort").value;
        var dirFilter = $("filterDirection").value;

        if (futuresOnly) {
            data = data.filter(function (item) { return item.is_futures; });
        }
        if (signalFilter !== "all") {
            data = data.filter(function (item) {
                return item.signals.some(function (s) { return s.signal === signalFilter; });
            });
        }
        if (dirFilter === "long") {
            data = data.filter(function (item) {
                return item.signals.some(function (s) {
                    return s.signal === "BREAKOUT_UP" || (s.signal === "FAKE_PINBAR" && s.details.indexOf("ниже") !== -1);
                });
            });
        } else if (dirFilter === "short") {
            data = data.filter(function (item) {
                return item.signals.some(function (s) {
                    return s.signal === "BREAKOUT_DOWN" || (s.signal === "FAKE_PINBAR" && s.details.indexOf("выше") !== -1);
                });
            });
        }
        if (volumeFilter > 0) {
            data = data.filter(function (item) {
                return item.signals.some(function (s) { return s.volume_ratio >= volumeFilter; });
            });
        }
        if (searchFilter) {
            data = data.filter(function (item) { return item.symbol.indexOf(searchFilter) !== -1; });
        }

        data = data.slice().sort(function (a, b) {
            switch (sortBy) {
                case "volume_ratio":
                    return Math.max.apply(null, b.signals.map(function (s) { return s.volume_ratio; })) -
                           Math.max.apply(null, a.signals.map(function (s) { return s.volume_ratio; }));
                case "volume_usdt":
                    return b.volume_usdt - a.volume_usdt;
                case "change_pct":
                    return Math.abs(b.change_pct) - Math.abs(a.change_pct);
                case "symbol":
                    return a.symbol.localeCompare(b.symbol);
                default:
                    return 0;
            }
        });

        return data;
    }

    // ══════════════════════════════════════════════
    //  MINI CHART (in table rows)
    // ══════════════════════════════════════════════

    function drawMiniChart(canvas, candles, levels) {
        var ctx = canvas.getContext("2d");
        var W = canvas.width;
        var H = canvas.height;
        var last = candles.slice(-30);
        if (last.length < 2) return;

        var lows = last.map(function (c) { return c.low; });
        var highs = last.map(function (c) { return c.high; });
        var minP = Math.min.apply(null, lows);
        var maxP = Math.max.apply(null, highs);
        var range = maxP - minP || 1;

        ctx.clearRect(0, 0, W, H);

        // Уровни
        if (levels) {
            ctx.strokeStyle = "rgba(88,166,255,0.25)";
            ctx.lineWidth = 1;
            ctx.setLineDash([2, 2]);
            levels.forEach(function (lvl) {
                if (lvl.price >= minP && lvl.price <= maxP) {
                    var y = H - ((lvl.price - minP) / range) * H;
                    ctx.beginPath();
                    ctx.moveTo(0, y);
                    ctx.lineTo(W, y);
                    ctx.stroke();
                }
            });
            ctx.setLineDash([]);
        }

        // Свечи
        var gap = 1;
        var candleW = Math.max(1, (W - gap * last.length) / last.length);
        last.forEach(function (c, i) {
            var x = i * (candleW + gap);
            var isGreen = c.close >= c.open;
            var wickX = x + candleW / 2;
            var highY = H - ((c.high - minP) / range) * H;
            var lowY = H - ((c.low - minP) / range) * H;

            ctx.strokeStyle = isGreen ? "rgba(63,185,80,0.6)" : "rgba(248,81,73,0.6)";
            ctx.lineWidth = 0.8;
            ctx.beginPath();
            ctx.moveTo(wickX, highY);
            ctx.lineTo(wickX, lowY);
            ctx.stroke();

            var bodyTop = H - ((Math.max(c.open, c.close) - minP) / range) * H;
            var bodyBot = H - ((Math.min(c.open, c.close) - minP) / range) * H;
            ctx.fillStyle = isGreen ? "#3fb950" : "#f85149";
            ctx.fillRect(x, bodyTop, candleW, Math.max(1, bodyBot - bodyTop));
        });
    }

    // ══════════════════════════════════════════════
    //  DETAIL CHART (full size in panel)
    // ══════════════════════════════════════════════

    function drawDetailChart(candles, levels, signals) {
        var canvas = $("detailChartCanvas");
        if (!canvas) return;
        var ctx = canvas.getContext("2d");
        var W = canvas.width;
        var H = canvas.height;
        var data = candles || [];
        if (data.length < 2) return;

        var lows = data.map(function (c) { return c.low; });
        var highs = data.map(function (c) { return c.high; });
        var minP = Math.min.apply(null, lows);
        var maxP = Math.max.apply(null, highs);
        var range = maxP - minP || 1;
        var pad = 20;
        var chartH = H - pad * 2;
        var chartW = W - pad;

        ctx.clearRect(0, 0, W, H);

        // Background
        ctx.fillStyle = "#1c2333";
        ctx.fillRect(0, 0, W, H);

        // Grid + price labels
        ctx.strokeStyle = "rgba(48,54,61,0.5)";
        ctx.lineWidth = 0.5;
        for (var i = 0; i <= 4; i++) {
            var y = pad + (chartH / 4) * i;
            ctx.beginPath();
            ctx.moveTo(pad, y);
            ctx.lineTo(W, y);
            ctx.stroke();
            var price = maxP - (range / 4) * i;
            ctx.fillStyle = "#6e7681";
            ctx.font = "10px monospace";
            ctx.textAlign = "left";
            ctx.fillText(formatPrice(price), 1, y + 3);
        }

        // Levels
        ctx.setLineDash([5, 3]);
        (levels || []).forEach(function (lvl) {
            if (lvl.price >= minP && lvl.price <= maxP) {
                var ly = pad + chartH - ((lvl.price - minP) / range) * chartH;
                var color;
                if (lvl.type === "volume") color = "rgba(88,166,255,0.5)";
                else if (lvl.type === "wick") color = "rgba(188,140,255,0.5)";
                else color = "rgba(63,185,80,0.5)";
                ctx.strokeStyle = color;
                ctx.lineWidth = 1.5;
                ctx.beginPath();
                ctx.moveTo(pad, ly);
                ctx.lineTo(W, ly);
                ctx.stroke();
            }
        });
        ctx.setLineDash([]);

        // Candlesticks
        var gap = 1;
        var candleW = Math.max(2, (chartW - gap * data.length) / data.length);
        data.forEach(function (c, idx) {
            var x = pad + idx * (candleW + gap);
            var isGreen = c.close >= c.open;
            var wickX = x + candleW / 2;
            var highY = pad + chartH - ((c.high - minP) / range) * chartH;
            var lowY = pad + chartH - ((c.low - minP) / range) * chartH;

            ctx.strokeStyle = isGreen ? "rgba(63,185,80,0.7)" : "rgba(248,81,73,0.7)";
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(wickX, highY);
            ctx.lineTo(wickX, lowY);
            ctx.stroke();

            var bodyTop = pad + chartH - ((Math.max(c.open, c.close) - minP) / range) * chartH;
            var bodyBot = pad + chartH - ((Math.min(c.open, c.close) - minP) / range) * chartH;
            ctx.fillStyle = isGreen ? "#3fb950" : "#f85149";
            ctx.fillRect(x, bodyTop, candleW, Math.max(1, bodyBot - bodyTop));
        });

        // Signal markers
        (signals || []).forEach(function (sig) {
            var relIdx = sig.candle_idx - (candles.length - data.length);
            if (relIdx < 0 || relIdx >= data.length) return;
            var candle = data[relIdx];
            if (!candle) return;

            var x = pad + relIdx * (candleW + gap) + candleW / 2;
            var emoji, color;
            if (sig.signal.indexOf("UP") !== -1) emoji = "▲";
            else if (sig.signal.indexOf("DOWN") !== -1) emoji = "▼";
            else emoji = "◆";

            if (sig.signal === "BREAKOUT_UP") color = "#3fb950";
            else if (sig.signal === "BREAKOUT_DOWN") color = "#f85149";
            else color = "#d29922";

            ctx.fillStyle = color;
            ctx.font = "bold 14px sans-serif";
            ctx.textAlign = "center";

            var markerY;
            if (sig.signal.indexOf("DOWN") !== -1) {
                markerY = pad + chartH - ((candle.low - minP) / range) * chartH + 16;
            } else {
                markerY = pad + chartH - ((candle.high - minP) / range) * chartH - 6;
            }
            ctx.fillText(emoji, x, markerY);
        });
    }

    // Экспорт для inline-скриптов
    window.drawDetailChart = drawDetailChart;

    // ══════════════════════════════════════════════
    //  DETAIL PANEL — обычный режим
    // ══════════════════════════════════════════════

    function openDetail(item) {
        $("detailSymbol").textContent = item.symbol;
        var currentPrice = livePrices[item.symbol] || item.price;
        $("detailPrice").textContent = "$" + formatPrice(currentPrice);

        var changeEl = $("detailChange");
        changeEl.textContent = (item.change_pct >= 0 ? "+" : "") + item.change_pct.toFixed(2) + "%";
        changeEl.style.color = item.change_pct >= 0 ? "var(--green)" : "var(--red)";

        $("tradingviewLink").href = "https://www.tradingview.com/chart/?symbol=BINANCE:" + item.symbol;
        $("binanceLink").href = "https://www.binance.com/en/trade/" + item.symbol.replace("USDT", "_USDT");

        drawDetailChart(item.candles, item.levels, item.signals);

        // Скрываем секцию конфлюенции
        var confSection = $("detailConfluence");
        if (confSection) confSection.style.display = "none";

        // Levels
        var levelsEl = $("detailLevelsList");
        levelsEl.innerHTML = "";
        (item.levels || []).forEach(function (lvl) {
            var typeColor;
            if (lvl.type === "volume") typeColor = "var(--blue)";
            else if (lvl.type === "wick") typeColor = "var(--purple)";
            else typeColor = "var(--green)";

            var starCount = Math.min(Math.round(lvl.strength), 5);
            var stars = "";
            for (var s = 0; s < starCount; s++) stars += "★";
            for (var s2 = starCount; s2 < 5; s2++) stars += "☆";

            levelsEl.innerHTML +=
                '<div class="level-row">' +
                    '<span class="level-price">$' + formatPrice(lvl.price) + "</span>" +
                    '<span class="level-type" style="color:' + typeColor + '">' + lvl.type + "</span>" +
                    '<span class="level-strength" style="color:var(--yellow)">' + stars + " (" + lvl.touches + " кас.)</span>" +
                "</div>";
        });

        // Signals
        var signalsEl = $("detailSignalsList");
        signalsEl.innerHTML = "";
        (item.signals || []).forEach(function (sig) {
            signalsEl.innerHTML +=
                '<div class="level-row">' +
                    renderSignalBadge(sig) +
                    '<span style="font-size:12px;color:var(--text-secondary)">' + sig.details + "</span>" +
                    '<span class="volume-text" style="color:var(--yellow)">' + sig.volume_ratio + "x</span>" +
                "</div>";
        });

        // Info
        $("detailVolume").textContent = formatVolume(item.volume_usdt);
        $("detailLevelCount").textContent = (item.levels || []).length;
        $("detailSignalCount").textContent = (item.signals || []).length;

        // TF tabs
        document.querySelectorAll(".detail-tf-btn").forEach(function (b) { b.classList.remove("active"); });
        var activeInterval = currentInterval === "multi" ? "1h" : currentInterval;
        var activeBtn = document.querySelector('.detail-tf-btn[data-detail-tf="' + activeInterval + '"]');
        if (activeBtn) activeBtn.classList.add("active");

        // Clear confluence item reference
        window._currentConfItem = null;

        $detailPanel.classList.add("open");
        var overlay = $("detailOverlay");
        if (overlay) overlay.classList.add("open");
    }

    // ════════���═════════════════════════════════════
    //  DETAIL PANEL — конфлюенция
    // ══════════════════════════════════════════════

    function openConfluenceDetail(item) {
        $("detailSymbol").textContent = item.symbol;
        var currentPrice = livePrices[item.symbol] || item.price;
        $("detailPrice").textContent = "$" + formatPrice(currentPrice);

        var changeEl = $("detailChange");
        changeEl.textContent = (item.change_pct >= 0 ? "+" : "") + item.change_pct.toFixed(2) + "%";
        changeEl.style.color = item.change_pct >= 0 ? "var(--green)" : "var(--red)";

        $("tradingviewLink").href = "https://www.tradingview.com/chart/?symbol=BINANCE:" + item.symbol;
        $("binanceLink").href = "https://www.binance.com/en/trade/" + item.symbol.replace("USDT", "_USDT");

        // Рисуем график первого доступного ТФ
        var firstTf = (item.active_timeframes && item.active_timeframes[0]) || "1h";
        var tfData = item.timeframes ? item.timeframes[firstTf] : null;
        if (tfData) {
            drawDetailChart(tfData.candles, tfData.levels, tfData.signals);
        }

        // ── Секция конфлюенции ──
        var confSection = $("detailConfluence");
        if (confSection) {
            confSection.style.display = "block";

            // Направление
            var dirColors = { LONG: "var(--green)", SHORT: "var(--red)", MIXED: "var(--yellow)", NEUTRAL: "var(--text-muted)" };
            var dirEmoji = { LONG: "🟢⬆", SHORT: "🔴⬇", MIXED: "🟡↔", NEUTRAL: "⚪" };

            $("confDirection").innerHTML =
                '<span style="color:' + (dirColors[item.confluence_direction] || "var(--text-muted)") +
                ';font-weight:700;font-size:16px">' +
                (dirEmoji[item.confluence_direction] || "") + " " + item.confluence_direction +
                "</span>";

            $("confScore").textContent = item.confluence_score + "/3 ТФ";
            $("confStrength").textContent = item.strength_score;

            // ТФ с сигналами
            var confTfsEl = $("confTimeframes");
            confTfsEl.innerHTML = "";
            (item.active_timeframes || []).forEach(function (tf) {
                var td = item.timeframes ? item.timeframes[tf] : null;
                if (!td) return;
                var sigCount = (td.signals || []).length;
                var sigTypes = (td.signals || []).map(function (s) {
                    if (s.signal === "BREAKOUT_UP") return "🟢";
                    if (s.signal === "BREAKOUT_DOWN") return "🔴";
                    return "🟡";
                }).join("");

                confTfsEl.innerHTML +=
                    '<div class="level-row" style="cursor:pointer" onclick="window._switchConfTf(\'' + tf + '\')">' +
                        '<span class="tf-badge" style="font-size:14px">' + tf + "</span>" +
                        '<span style="font-size:13px">' + sigCount + " сигн. " + sigTypes + "</span>" +
                        '<span style="font-size:11px;color:var(--text-muted)">' + (td.levels || []).length + " уровней</span>" +
                    "</div>";
            });

            // Совпадающие уровни
            var matchLvlEl = $("confMatchingLevels");
            matchLvlEl.innerHTML = "";
            var matchLevels = item.matching_levels || [];
            if (matchLevels.length > 0) {
                matchLevels.forEach(function (ml) {
                    var tfBadgesHtml = ml.timeframes.map(function (tf) {
                        return '<span class="tf-badge">' + tf + "</span>";
                    }).join(" ");
                    matchLvlEl.innerHTML +=
                        '<div class="level-row">' +
                            '<span class="level-price" style="color:var(--purple)">$' + formatPrice(ml.price) + "</span>" +
                            "<span>" + tfBadgesHtml + "</span>" +
                            '<span style="font-size:12px;color:var(--text-muted)">' + ml.touches + " касаний</span>" +
                        "</div>";
                });
            } else {
                matchLvlEl.innerHTML = '<div style="color:var(--text-muted);font-size:12px;padding:8px">Нет совпадающих уровней</div>';
            }
        }

        // Сохраняем для переключения ТФ
        window._currentConfItem = item;
        window._switchConfTf = function (tf) {
            var tfd = item.timeframes ? item.timeframes[tf] : null;
            if (tfd) {
                drawDetailChart(tfd.candles, tfd.levels, tfd.signals);
                document.querySelectorAll(".detail-tf-btn").forEach(function (b) { b.classList.remove("active"); });
                var btn = document.querySelector('.detail-tf-btn[data-detail-tf="' + tf + '"]');
                if (btn) btn.classList.add("active");
            }
        };

        // Все сигналы
        var signalsEl = $("detailSignalsList");
        signalsEl.innerHTML = "";
        (item.all_signals || []).forEach(function (sig) {
            signalsEl.innerHTML +=
                '<div class="level-row">' +
                    '<span class="tf-badge">' + sig.timeframe + "</span>" +
                    renderSignalBadge(sig) +
                    '<span style="font-size:11px;color:var(--text-secondary)">' + sig.details + "</span>" +
                    '<span class="volume-text" style="color:var(--yellow)">' + sig.volume_ratio + "x</span>" +
                "</div>";
        });

        // Уровни первого ТФ
        var levelsEl = $("detailLevelsList");
        levelsEl.innerHTML = "";
        if (tfData && tfData.levels) {
            tfData.levels.forEach(function (lvl) {
                var typeColor;
                if (lvl.type === "volume") typeColor = "var(--blue)";
                else if (lvl.type === "wick") typeColor = "var(--purple)";
                else typeColor = "var(--green)";
                levelsEl.innerHTML +=
                    '<div class="level-row">' +
                        '<span class="level-price">$' + formatPrice(lvl.price) + "</span>" +
                        '<span class="level-type" style="color:' + typeColor + '">' + lvl.type + "</span>" +
                        '<span class="level-strength" style="color:var(--yellow)">(' + lvl.touches + " кас.)</span>" +
                    "</div>";
            });
        }

        // Info
        $("detailVolume").textContent = formatVolume(item.volume_usdt);

        var totalLevels = 0;
        if (item.timeframes) {
            Object.keys(item.timeframes).forEach(function (tf) {
                totalLevels += (item.timeframes[tf].levels || []).length;
            });
        }
        $("detailLevelCount").textContent = totalLevels;
        $("detailSignalCount").textContent = (item.all_signals || []).length;

        // TF tabs
        document.querySelectorAll(".detail-tf-btn").forEach(function (b) { b.classList.remove("active"); });
        var btn = document.querySelector('.detail-tf-btn[data-detail-tf="' + firstTf + '"]');
        if (btn) btn.classList.add("active");

        $detailPanel.classList.add("open");
        var overlay = $("detailOverlay");
        if (overlay) overlay.classList.add("open");
    }

    // ══════════════════════════════════════════════
    //  CLOSE DETAIL
    // ══════════════════════════════════════════════

    function closeDetail() {
        $detailPanel.classList.remove("open");
        var overlay = $("detailOverlay");
        if (overlay) overlay.classList.remove("open");
    }

    // ══════════════════════════════════════════════
    //  SETTINGS
    // ══════════════════════════════════════════════

    async function loadSettings() {
        try {
            var res = await fetch(API_BASE + "/api/settings");
            var s = await res.json();
            $("setVolumeMult").value = s.volume_multiplier;
            $("setReturnCandles").value = s.return_candles;
            $("setPinbarRatio").value = s.pinbar_wick_ratio;
            $("setMinTouches").value = s.min_touches;
            $("setWickRatio").value = s.wick_ratio;
            $("setMinVolume").value = s.min_volume_usdt;
        } catch (e) {
            console.error("Load settings error:", e);
            showToast("❌ Ошибка загрузки настроек", "error");
        }
    }

    async function saveSettings() {
        var payload = {
            volume_multiplier: parseFloat($("setVolumeMult").value),
            return_candles:    parseInt($("setReturnCandles").value),
            pinbar_wick_ratio: parseFloat($("setPinbarRatio").value),
            min_touches:       parseInt($("setMinTouches").value),
            wick_ratio:        parseFloat($("setWickRatio").value),
            min_volume_usdt:   parseFloat($("setMinVolume").value),
        };
        try {
            var res = await fetch(API_BASE + "/api/settings", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
            });
            if (res.ok) {
                $settingsModal.classList.remove("open");
                showToast("✅ Настройки сохранены!", "success");
                setTimeout(forceScan, 500);
            } else {
                showToast("❌ Ошибка сохранения", "error");
            }
        } catch (e) {
            console.error("Save settings error:", e);
            showToast("❌ Ошибка сохранения настроек", "error");
        }
    }

    // ══════════════════════════════════════════════
    //  HELPERS
    // ══════════════════════════════════════════════

    function formatPrice(price) {
        if (typeof price !== "number" || isNaN(price)) return "0.00";
        if (price >= 1000) return price.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        if (price >= 1) return price.toFixed(4);
        if (price >= 0.01) return price.toFixed(6);
        return price.toFixed(8);
    }

    function formatVolume(vol) {
        if (typeof vol !== "number" || isNaN(vol)) return "$0";
        if (vol >= 1e9) return "$" + (vol / 1e9).toFixed(2) + "B";
        if (vol >= 1e6) return "$" + (vol / 1e6).toFixed(2) + "M";
        if (vol >= 1e3) return "$" + (vol / 1e3).toFixed(0) + "K";
        return "$" + vol.toFixed(0);
    }

    // ══════════════════════════════════════════════
    //  INIT
    // ══════════════════════════════════════════════

    function init() {
        // ── TF tabs (включая MULTI) ──
        document.querySelectorAll(".tf-tab").forEach(function (tab) {
            tab.addEventListener("click", function () {
                document.querySelectorAll(".tf-tab").forEach(function (t) { t.classList.remove("active"); });
                tab.classList.add("active");
                currentInterval = tab.dataset.tf;
                renderTable();

                if (currentInterval === "multi" && confluenceData.length === 0) {
                    fetchConfluence();
                }
            });
        });

        // ── Buttons ──
        $("btnRefresh").addEventListener("click", forceScan);

        $("btnSound").addEventListener("click", function () {
            soundEnabled = !soundEnabled;
            $("btnSound").textContent = soundEnabled ? "🔔" : "🔕";
            showToast(soundEnabled ? "🔔 Звук включён" : "🔕 Звук выключен", "info");
            if (soundEnabled) {
                try { getAudioContext(); } catch (e) { /* ignore */ }
            }
        });

        var futuresBtn = $("btnFutures");
        if (futuresBtn) {
            futuresBtn.addEventListener("click", function () {
                futuresOnly = !futuresOnly;
                futuresBtn.classList.toggle("active", futuresOnly);
                futuresBtn.textContent = futuresOnly ? "📋 Futures ✓" : "📋 Futures";
                renderTable();
                showToast(futuresOnly ? "📋 Только фьючерсные пары" : "📋 Все пары", "info");
            });
        }

        // ── Settings ──
        $("btnSettings").addEventListener("click", function () {
            loadSettings();
            $settingsModal.classList.add("open");
        });

        $("settingsCancel").addEventListener("click", function () {
            $settingsModal.classList.remove("open");
        });

        $("settingsSave").addEventListener("click", saveSettings);

        $settingsModal.addEventListener("click", function (e) {
            if (e.target === $settingsModal) $settingsModal.classList.remove("open");
        });

        // ── Detail panel ──
        $("detailClose").addEventListener("click", closeDetail);

        // ── Filters ──
        ["filterSignal", "filterVolume", "filterSearch", "filterSort", "filterDirection"].forEach(function (id) {
            var el = $(id);
            if (el) {
                el.addEventListener("input", renderTable);
                el.addEventListener("change", renderTable);
            }
        });

        // ── Detail TF switching ──
        document.querySelectorAll(".detail-tf-btn").forEach(function (btn) {
            btn.addEventListener("click", function () {
                document.querySelectorAll(".detail-tf-btn").forEach(function (b) { b.classList.remove("active"); });
                btn.classList.add("active");
                var tf = btn.dataset.detailTf;
                var sym = $("detailSymbol").textContent;

                // Если есть конфлюенция — используем кэш
                if (window._currentConfItem && window._currentConfItem.symbol === sym) {
                    var tfd = window._currentConfItem.timeframes ? window._currentConfItem.timeframes[tf] : null;
                    if (tfd) {
                        drawDetailChart(tfd.candles, tfd.levels, tfd.signals);

                        // Обновляем уровни
                        var levelsEl = $("detailLevelsList");
                        levelsEl.innerHTML = "";
                        (tfd.levels || []).forEach(function (lvl) {
                            var typeColor;
                            if (lvl.type === "volume") typeColor = "var(--blue)";
                            else if (lvl.type === "wick") typeColor = "var(--purple)";
                            else typeColor = "var(--green)";
                            levelsEl.innerHTML +=
                                '<div class="level-row">' +
                                    '<span class="level-price">$' + formatPrice(lvl.price) + "</span>" +
                                    '<span class="level-type" style="color:' + typeColor + '">' + lvl.type + "</span>" +
                                    '<span class="level-strength" style="color:var(--yellow)">(' + lvl.touches + " кас.)</span>" +
                                "</div>";
                        });
                        return;
                    }
                }

                // Иначе загружаем с сервера
                fetch(API_BASE + "/api/symbol/" + sym)
                    .then(function (r) { return r.json(); })
                    .then(function (data) {
                        if (data.timeframes && data.timeframes[tf]) {
                            var tfd = data.timeframes[tf];
                            drawDetailChart(tfd.candles, tfd.levels, tfd.signals);

                            var levelsEl = $("detailLevelsList");
                            levelsEl.innerHTML = "";
                            (tfd.levels || []).forEach(function (lvl) {
                                var typeColor;
                                if (lvl.type === "volume") typeColor = "var(--blue)";
                                else if (lvl.type === "wick") typeColor = "var(--purple)";
                                else typeColor = "var(--green)";
                                levelsEl.innerHTML +=
                                    '<div class="level-row">' +
                                        '<span class="level-price">$' + formatPrice(lvl.price) + "</span>" +
                                        '<span class="level-type" style="color:' + typeColor + '">' + lvl.type + "</span>" +
                                        '<span class="level-strength" style="color:var(--yellow)">(' + lvl.touches + " кас.)</span>" +
                                    "</div>";
                            });

                            var signalsEl = $("detailSignalsList");
                            signalsEl.innerHTML = "";
                            (tfd.signals || []).slice(0, 10).forEach(function (sig) {
                                signalsEl.innerHTML +=
                                    '<div class="level-row">' +
                                        renderSignalBadge(sig) +
                                        '<span style="font-size:12px;color:var(--text-secondary)">' + sig.details + "</span>" +
                                        '<span class="volume-text" style="color:var(--yellow)">' + sig.volume_ratio + "x</span>" +
                                    "</div>";
                            });
                        }
                    })
                    .catch(function (err) {
                        console.error("Detail TF error:", err);
                    });
            });
        });

        // ── Keyboard shortcuts ──
        document.addEventListener("keydown", function (e) {
            // Escape
            if (e.key === "Escape") {
                closeDetail();
                $settingsModal.classList.remove("open");
            }

            // Ctrl+K / Cmd+K — search
            if ((e.ctrlKey || e.metaKey) && e.key === "k") {
                e.preventDefault();
                $("filterSearch").focus();
            }

            // No hotkeys in inputs
            var active = document.activeElement;
            var isInput = active && (
                active.tagName === "INPUT" ||
                active.tagName === "SELECT" ||
                active.tagName === "TEXTAREA"
            );

            if (!isInput && !e.ctrlKey && !e.metaKey && !e.altKey) {
                if (e.key === "1") document.querySelector('.tf-tab[data-tf="15m"]').click();
                if (e.key === "2") document.querySelector('.tf-tab[data-tf="1h"]').click();
                if (e.key === "3") document.querySelector('.tf-tab[data-tf="4h"]').click();
                if (e.key === "4") document.querySelector('.tf-tab[data-tf="multi"]').click();
                if (e.key === "r" || e.key === "к") forceScan();
                if (e.key === "f" || e.key === "а") {
                    var fb = $("btnFutures");
                    if (fb) fb.click();
                }
                if (e.key === "s" || e.key === "ы") $("btnSound").click();
            }
        });

        // ── Connect WebSocket ──
        connectWS();

        // ── Fallback: REST if WS doesn't deliver in 5s ──
        setTimeout(function () {
            if (!allData[currentInterval] || allData[currentInterval].length === 0) {
                console.log("[FALLBACK] Loading via REST...");
                fetchData("15m");
                fetchData("1h");
                fetchData("4h");
            }
            if (confluenceData.length === 0) {
                fetchConfluence();
            }
        }, 5000);

        console.log("🚀 Crypto Breakout Screener initialized");
        console.log("⌨️  Hotkeys: 1/2/3/4=TF R=Scan S=Sound F=Futures Ctrl+K=Search Esc=Close");
    }

    // ══════════════════════════════════════════════
    //  START
    // ══════════════════════════════════════════════

    document.addEventListener("DOMContentLoaded", init);

})();