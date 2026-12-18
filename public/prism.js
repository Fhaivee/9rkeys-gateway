// Shared interactive scroll-morphing 3D Glassmorphic Triangular Prism & reveal driver
(function () {
  function initReveals() {
    const els = [...document.querySelectorAll("[data-reveal]")];
    if (!els.length) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches || !("IntersectionObserver" in window)) {
      els.forEach((e) => e.setAttribute("data-reveal", "shown"));
      return;
    }
    const io = new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (en.isIntersecting) {
          en.target.setAttribute("data-reveal", "shown");
          io.unobserve(en.target);
        }
      }
    }, { threshold: 0.14, rootMargin: "0px 0px -40px 0px" });
    els.forEach((e) => io.observe(e));
  }

  function initPrism3D() {
    const deskCv = document.getElementById("heroCanvasDesk");
    const heroCv = document.getElementById("heroCanvas");
    const dashCv = document.getElementById("dashPrism");
    const amb = document.getElementById("ambientCanvas");
    const loginEl = document.getElementById("login");
    const appEl = document.getElementById("app");
    const secModels = document.getElementById("models");
    const secQuotas = document.getElementById("quotas");
    if (!deskCv && !heroCv && !dashCv && !amb) return;

    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const coarse = matchMedia("(hover: none), (pointer: coarse)").matches;
    const isDesktop = () => {
      if (!deskCv) return false;
      const stage = deskCv.parentElement;
      return stage ? getComputedStyle(stage).display !== "none" : window.innerWidth >= 1024;
    };
    const actx = amb ? amb.getContext("2d") : null;

    // Static triangle topology (6 vertices, 5 faces, 9 edges) that morphs continuously:
    // morph = 0 -> Triangular Prism | morph = 1 -> Sharp Tetrahedron Pyramid | morph = 2 -> Star Merkaba
    const faces = [
      { idx: [0, 2, 1] },
      { idx: [3, 4, 5] },
      { idx: [0, 1, 4, 3] },
      { idx: [1, 2, 5, 4] },
      { idx: [2, 0, 3, 5] },
    ];
    const edges = [[0, 1], [1, 2], [2, 0], [3, 4], [4, 5], [5, 3], [0, 3], [1, 4], [2, 5]];

    function buildMorphMesh(m, isCore) {
      // Segment 0..1: Prism -> Tetrahedron Pyramid; Segment 1..2: Pyramid -> Inverted Star Dual Triangle
      const t1 = Math.max(0, Math.min(1, m));
      const t2 = Math.max(0, Math.min(1, m - 1));
      const sc = isCore ? 0.46 : 1.0;

      // Top cap radius shrinks 1.02 -> 0.04 at morph=1, then flares back to 1.15 inverted at morph=2
      const rTop = (t2 > 0 ? 0.04 + t2 * 1.11 : 1.02 * (1 - t1 * 0.96)) * sc;
      const rBot = (1.02 + t1 * 0.24 - t2 * 0.11) * sc;
      const yTop = (-1.18 - t1 * 0.14 + t2 * 1.32) * sc;
      const yBot = (1.18 + t1 * 0.06 - t2 * 1.32) * sc;
      const twistTop = t2 * (Math.PI / 3) + (isCore ? Math.PI / 3 : 0);
      const twistBot = isCore ? Math.PI / 3 : 0;

      const verts = [];
      for (let k = 0; k < 3; k++) {
        const a = (k * Math.PI * 2) / 3 - Math.PI / 2 + twistTop;
        verts.push([Math.cos(a) * rTop, yTop, Math.sin(a) * rTop]);
      }
      for (let k = 0; k < 3; k++) {
        const a = (k * Math.PI * 2) / 3 - Math.PI / 2 + twistBot;
        verts.push([Math.cos(a) * rBot, yBot, Math.sin(a) * rBot]);
      }
      return { verts, faces, edges };
    }

    const motes = [];
    const moteCols = ["#8052ff", "#ffb829", "#28c4a4", "#38bdf8"];
    for (let i = 0; i < 26; i++) {
      motes.push({
        a: (i / 26) * Math.PI * 2,
        rad: 1.38 + (i % 4) * 0.16,
        y: Math.sin(i * 2.1) * 0.72,
        tilt: ((i % 3) - 1) * 0.34,
        sp: 0.0045 + (i % 5) * 0.0009,
        r: 2.3 + (i % 3) * 1.1,
        col: moteCols[i % moteCols.length],
      });
    }

    const ambCols = ["#8052ff", "#ffb829", "#15846e", "#28c4a4", "#38bdf8"];
    const ambCount = coarse ? 24 : 44;
    const ambPts = [];
    for (let i = 0; i < ambCount; i++) {
      const fg = i < (coarse ? 4 : 7);
      const isDot = i % 3 !== 0;
      ambPts.push({
        x: Math.random(),
        y: Math.random(),
        vx: (Math.random() - 0.5) * 0.00032,
        vy: -0.00018 - Math.random() * 0.00034,
        r: fg ? 9 + Math.random() * 11 : (isDot ? 1.4 + Math.random() * 1.8 : 2.6 + Math.random() * 3.4),
        rot: Math.random() * Math.PI * 2,
        vr: (Math.random() - 0.5) * 0.008,
        ph: Math.random() * Math.PI * 2,
        depth: fg ? 0.00016 : 0.00007,
        isDot,
        col: ambCols[i % ambCols.length],
        op: fg ? 0.22 + Math.random() * 0.14 : 0.18 + Math.random() * 0.20,
        lw: fg ? 2.0 : 1.0,
      });
    }

    function rotVec(v, rx, ry, rz) {
      let [x, y, z] = v;
      const cx = Math.cos(rx), sx = Math.sin(rx);
      let y1 = y * cx - z * sx, z1 = y * sx + z * cx;
      y = y1; z = z1;
      const cy = Math.cos(ry), sy = Math.sin(ry);
      let x1 = x * cy + z * sy, z2 = -x * sy + z * cy;
      x = x1; z = z2;
      const cz = Math.cos(rz), sz = Math.sin(rz);
      return [x * cz - y * sz, x * sz + y * cz, z];
    }
    const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const cross = (a, b) => [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0],
    ];
    const norm = (v) => {
      const l = Math.hypot(v[0], v[1], v[2]) || 1;
      return [v[0] / l, v[1] / l, v[2] / l];
    };
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const clamp01 = (v) => Math.max(0, Math.min(1, v));

    let ptrX = 0, ptrY = 0, rx = 0.42, ry = -0.46, lx = -0.4, ly = -0.35;
    let morph = 0, stageX = 0.72, stageY = 0.52, stageOp = 1, pulseBoost = 0, t = 0, raf = 0;

    window.pulsePrism = () => {
      pulseBoost = 1;
    };

    if (!reduce) {
      window.addEventListener("pointermove", (e) => {
        ptrX = (e.clientX / Math.max(1, innerWidth)) * 2 - 1;
        ptrY = (e.clientY / Math.max(1, innerHeight)) * 2 - 1;
      }, { passive: true });
      window.addEventListener("pointerdown", (e) => {
        if (e.pointerType === "touch") {
          ptrX = ((e.clientX / Math.max(1, innerWidth)) * 2 - 1) * 0.7;
          ptrY = ((e.clientY / Math.max(1, innerHeight)) * 2 - 1) * 0.7;
        }
        if (e.target && e.target.closest && e.target.closest("a,button,input,select")) return;
        pulseBoost = 1;
      }, { passive: true });
    }

    function targetScrollState() {
      if (!isDesktop() || !secModels || !secQuotas) {
        const mobMorph = !isDesktop() ? clamp01((window.scrollY || 0) / Math.max(1, innerHeight * 1.4)) * 0.65 : 0;
        return { morph: mobMorph, xFrac: 0.5, yFrac: 0.5, op: 1 };
      }
      const vh = Math.max(1, innerHeight);
      const y = window.scrollY || 0;
      const mTop = secModels.offsetTop + secModels.offsetHeight * 0.5 - vh * 0.5;
      const qTop = secQuotas.offsetTop + secQuotas.offsetHeight * 0.5 - vh * 0.5;
      const p1 = mTop > 0 ? clamp01(y / mTop) : 0;
      const p2 = qTop > mTop ? clamp01((y - mTop) / (qTop - mTop)) : 0;
      const fadeOut = qTop > 0 ? clamp01(1 - Math.max(0, y - qTop) / (vh * 0.65)) : 1;

      if (p2 <= 0) {
        // Transition Hero (right 0.72) -> Models (left 0.27), morph 0 -> 1
        const e = p1 * p1 * (3 - 2 * p1);
        return { morph: e, xFrac: 0.72 - e * 0.45, yFrac: 0.52 - Math.sin(e * Math.PI) * 0.04, op: 1 };
      }
      // Transition Models (left 0.27) -> Quotas (right 0.73), morph 1 -> 2
      const e2 = p2 * p2 * (3 - 2 * p2);
      return {
        morph: 1 + e2,
        xFrac: 0.27 + e2 * 0.46,
        yFrac: 0.52 - e2 * 0.03,
        op: 0.35 + fadeOut * 0.65,
      };
    }

    function getActiveCanvas() {
      const loginVisible = !loginEl || !loginEl.classList.contains("hide");
      const cv = loginVisible ? (isDesktop() ? deskCv : heroCv) : dashCv;
      const dpr = Math.min(window.devicePixelRatio || 1, coarse ? 1.25 : 1.5);
      if (amb) {
        const adpr = Math.min(dpr, 1.25);
        const aw = Math.round(innerWidth * adpr);
        const ah = Math.round(innerHeight * adpr);
        if (amb.width !== aw || amb.height !== ah) { amb.width = aw; amb.height = ah; }
      }
      if (!cv) return null;
      const ctx = cv.getContext("2d");
      if (!ctx) return null;
      const rect = cv.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return null;
      const isDash = cv === dashCv;
      const w = Math.max(isDash ? 90 : 300, Math.round(rect.width * dpr));
      const h = Math.max(isDash ? 80 : 260, Math.round(rect.height * dpr));
      if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
      return { cv, ctx, w, h, dpr, isDash };
    }

    function projectMesh(mesh, mRx, mRy, mRz, cx, cy, scale, fov, yOff) {
      const rv = mesh.verts.map((v) => rotVec(v, mRx, mRy, mRz));
      const pv = rv.map(([x, y, z]) => {
        const p = fov / (fov - z);
        return [cx + x * scale * p, cy + (y + yOff) * scale * p, z, p];
      });
      return { rv, pv };
    }

    function drawMeshFaces(ctx, mesh, rv, pv, L, isCore, cx, cy) {
      const sorted = mesh.faces.map((f) => {
        const vs = f.idx.map((i) => rv[i]);
        const pvs = f.idx.map((i) => pv[i]);
        const cenZ = vs.reduce((s, v) => s + v[2], 0) / vs.length;
        const n = norm(cross(sub(vs[1], vs[0]), sub(vs[2], vs[0])));
        return { pvs, cenZ, n };
      }).sort((a, b) => a.cenZ - b.cenZ);

      for (const item of sorted) {
        const { pvs, n } = item;
        const facing = n[2] > 0 ? 1 : -1;
        const nn = [n[0] * facing, n[1] * facing, n[2] * facing];
        const ndotl = Math.max(0, dot(nn, L));
        const fresnel = Math.pow(1 - Math.min(1, Math.abs(nn[2])), 1.9);

        ctx.beginPath();
        pvs.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p[0], p[1]) : ctx.lineTo(p[0], p[1])));
        ctx.closePath();

        const x0 = pvs[0][0], y0 = pvs[0][1];
        const x1 = pvs[Math.min(2, pvs.length - 1)][0], y1 = pvs[Math.min(2, pvs.length - 1)][1];
        const g = ctx.createLinearGradient(x0, y0, x1, y1);
        if (isCore) {
          g.addColorStop(0, `rgba(128,82,255,${(0.16 + ndotl * 0.28).toFixed(3)})`);
          g.addColorStop(0.55, `rgba(40,196,164,${(0.09 + fresnel * 0.20).toFixed(3)})`);
          g.addColorStop(1, `rgba(255,184,41,${(0.12 + ndotl * 0.24).toFixed(3)})`);
        } else {
          const alphaBase = facing > 0 ? 0.065 : 0.03;
          const spec = Math.pow(ndotl, 3) * (0.24 + pulseBoost * 0.18);
          g.addColorStop(0, `rgba(128,82,255,${(alphaBase + fresnel * 0.18).toFixed(3)})`);
          g.addColorStop(0.5, `rgba(255,255,255,${(0.02 + spec).toFixed(3)})`);
          g.addColorStop(1, `rgba(21,132,110,${(alphaBase + ndotl * 0.14).toFixed(3)})`);
        }
        ctx.fillStyle = g;
        ctx.fill();

        if (!isCore && facing > 0 && ndotl > 0.42) {
          ctx.save();
          ctx.clip();
          const sg = ctx.createLinearGradient(cx - 120, cy - 140, cx + 140, cy + 140);
          const sOp = ((ndotl - 0.42) * 0.36).toFixed(3);
          sg.addColorStop(0, "rgba(255,255,255,0)");
          sg.addColorStop(0.46, `rgba(255,255,255,${sOp})`);
          sg.addColorStop(0.54, "rgba(255,255,255,0)");
          ctx.fillStyle = sg;
          ctx.fill();
          ctx.restore();
        }
      }
    }

    function drawMeshEdges(ctx, mesh, pv, isCore) {
      ctx.save();
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      for (const [i, j] of mesh.edges) {
        const a = pv[i], b = pv[j];
        const front = (a[2] + b[2]) * 0.5 > 0;
        const g = ctx.createLinearGradient(a[0], a[1], b[0], b[1]);
        if (isCore) {
          g.addColorStop(0, "rgba(255,184,41,0.62)");
          g.addColorStop(1, "rgba(128,82,255,0.62)");
          ctx.lineWidth = 1.1;
          ctx.strokeStyle = g;
          ctx.beginPath();
          ctx.moveTo(a[0], a[1]);
          ctx.lineTo(b[0], b[1]);
          ctx.stroke();
        } else {
          const op = front ? 0.92 : 0.28;
          g.addColorStop(0, `rgba(255,255,255,${op})`);
          g.addColorStop(0.5, `rgba(128,82,255,${op})`);
          g.addColorStop(1, `rgba(40,196,164,${op})`);
          if (front) {
            ctx.strokeStyle = `rgba(128,82,255,${(0.18 + pulseBoost * 0.16).toFixed(3)})`;
            ctx.lineWidth = 5.4 + pulseBoost * 3.5;
            ctx.beginPath();
            ctx.moveTo(a[0], a[1]);
            ctx.lineTo(b[0], b[1]);
            ctx.stroke();
          }
          ctx.strokeStyle = g;
          ctx.lineWidth = front ? 1.65 : 0.95;
          ctx.beginPath();
          ctx.moveTo(a[0], a[1]);
          ctx.lineTo(b[0], b[1]);
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    function drawRefraction(ctx, cx, cy, scale, tiltX, tiltY) {
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      const inX = cx - scale * 2.2, inY = cy - scale * 0.72 - tiltX * scale * 0.55;
      const hitX = cx - scale * 0.30, hitY = cy - scale * 0.04;
      const ig = ctx.createLinearGradient(inX, inY, hitX, hitY);
      ig.addColorStop(0, "rgba(255,255,255,0)");
      ig.addColorStop(0.78, "rgba(255,255,255,0.22)");
      ig.addColorStop(1, `rgba(255,255,255,${(0.46 + pulseBoost * 0.35).toFixed(3)})`);
      ctx.strokeStyle = ig;
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.moveTo(inX, inY);
      ctx.lineTo(hitX, hitY);
      ctx.stroke();

      // Travelling light photon along incident ray
      if (!reduce) {
        const u = (t * 0.018) % 1;
        const px = inX + (hitX - inX) * u, py = inY + (hitY - inY) * u;
        ctx.fillStyle = "rgba(255,255,255,0.85)";
        ctx.beginPath();
        ctx.arc(px, py, 2.2, 0, Math.PI * 2);
        ctx.fill();
      }

      const spectrum = [
        { col: "255,184,41", ang: 0.16, a: 0.24, w: 15 },
        { col: "40,196,164", ang: 0.27, a: 0.20, w: 17 },
        { col: "56,189,248", ang: 0.38, a: 0.18, w: 16 },
        { col: "128,82,255", ang: 0.49, a: 0.26, w: 22 },
      ];
      const exX = cx + scale * 0.24, exY = cy + scale * 0.04;
      const spread = 0.85 + Math.abs(tiltY) * 0.55;
      spectrum.forEach((band, bi) => {
        const ang = (band.ang + tiltX * 0.22) * spread;
        const len = scale * 2.35;
        const tx = exX + Math.cos(ang) * len, ty = exY + Math.sin(ang) * len;
        const bg = ctx.createLinearGradient(exX, exY, tx, ty);
        bg.addColorStop(0, `rgba(${band.col},${(band.a + pulseBoost * 0.2).toFixed(3)})`);
        bg.addColorStop(0.55, `rgba(${band.col},${(band.a * 0.44).toFixed(3)})`);
        bg.addColorStop(1, `rgba(${band.col},0)`);
        ctx.strokeStyle = bg;
        ctx.lineWidth = band.w * (scale / 140);
        ctx.beginPath();
        ctx.moveTo(exX, exY);
        ctx.lineTo(tx, ty);
        ctx.stroke();

        // Chromatic pulse photon travelling outward along refracted ray
        if (!reduce) {
          const pu = (t * 0.015 + bi * 0.24) % 1;
          ctx.fillStyle = `rgba(${band.col},${(0.85 * (1 - pu)).toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(exX + (tx - exX) * pu, exY + (ty - exY) * pu, 2.0, 0, Math.PI * 2);
          ctx.fill();
        }
      });
      ctx.restore();
    }

    function drawSatellites(ctx, cx, cy, scale, m, dpr) {
      // Satellite orbiting 3D triangles unfurl cleanly during #models & #quotas scroll morph
      const expand = clamp01(1 - Math.abs(m - 1.15) * 0.85);
      const ringAlpha = clamp01(m - 1.15);
      if (expand > 0.03) {
        const sats = [
          { col: "#ffb829", ang: t * 0.008, rad: 1.52 * expand },
          { col: "#8052ff", ang: t * 0.008 + (Math.PI * 2) / 3, rad: 1.52 * expand },
          { col: "#28c4a4", ang: t * 0.008 + (Math.PI * 4) / 3, rad: 1.52 * expand },
        ];
        ctx.save();
        for (const s of sats) {
          const p3 = rotVec([Math.cos(s.ang) * s.rad, Math.sin(s.ang * 2) * 0.35, Math.sin(s.ang) * s.rad], rx * 0.5, ry * 0.35, 0);
          const p = 4.5 / (4.5 - p3[2]);
          const sx = cx + p3[0] * scale * p, sy = cy + p3[1] * scale * p;
          ctx.globalAlpha = expand * 0.28;
          ctx.strokeStyle = s.col;
          ctx.lineWidth = 1.1 * dpr;
          ctx.setLineDash([4 * dpr, 5 * dpr]);
          ctx.beginPath();
          ctx.moveTo(cx, cy);
          ctx.lineTo(sx, sy);
          ctx.stroke();
          ctx.setLineDash([]);
          tri(ctx, sx, sy, 16 * dpr * p * expand, s.ang * 1.8, s.col, expand * 0.88, 1.5 * dpr);
        }
        ctx.restore();
      }
      if (ringAlpha > 0.04 && !reduce) {
        const pulse = (t * 0.012) % 1;
        tri(ctx, cx, cy, scale * (0.9 + pulse * 0.95), -ry * 0.5, "#8052ff", ringAlpha * (1 - pulse) * 0.45, 1.3 * dpr);
      }
    }

    function tri(c, x, y, r, ang, col, op, lw) {
      c.save();
      c.translate(x, y);
      c.rotate(ang);
      c.beginPath();
      for (let k = 0; k < 3; k++) {
        const th = (k * Math.PI * 2) / 3;
        const vx = Math.cos(th) * r, vy = Math.sin(th) * r;
        k === 0 ? c.moveTo(vx, vy) : c.lineTo(vx, vy);
      }
      c.closePath();
      c.globalAlpha = op;
      c.strokeStyle = col;
      c.lineWidth = lw;
      c.stroke();
      c.restore();
    }

    let lastTs = performance.now();
    function draw(dtStep = 1) {
      const active = getActiveCanvas();
      const dpr = Math.min(window.devicePixelRatio || 1, coarse ? 1.25 : 1.5);
      const loginVisible = !loginEl || !loginEl.classList.contains("hide");
      pulseBoost *= Math.pow(0.93, dtStep);
      if (coarse) {
        ptrX *= Math.pow(0.96, dtStep);
        ptrY *= Math.pow(0.96, dtStep);
      }

      if (active) {
        const { ctx, w, h, isDash } = active;
        const targ = isDash ? { morph: 0.28 + Math.sin(t * 0.01) * 0.25, xFrac: 0.5, yFrac: 0.5, op: 1 } : targetScrollState();
        morph += (targ.morph - morph) * (reduce ? 1 : 0.08);
        stageX += (targ.xFrac - stageX) * (reduce ? 1 : 0.08);
        stageY += (targ.yFrac - stageY) * (reduce ? 1 : 0.08);
        stageOp += (targ.op - stageOp) * (reduce ? 1 : 0.1);

        const cx = w * stageX, cy = h * stageY;
        const baseDim = isDash ? Math.min(w, h) * 1.12 : (isDesktop() ? Math.min(w * 0.42, h * 0.62) : Math.min(w, h) * 1.06);
        const scale = baseDim * 0.24;
        const floatY = reduce ? 0 : Math.sin(t * 0.028) * 0.085;

        const idleRx = 0.40 + (reduce ? 0 : Math.sin(t * 0.018) * 0.15);
        const idleRy = -0.46 + (reduce ? 0 : t * (0.0095 + pulseBoost * 0.028)) + morph * 0.65;
        const targRx = reduce ? idleRx : idleRx + ptrY * (isDash ? 0.34 : (coarse ? 0.32 : 0.48));
        const targRy = reduce ? idleRy : idleRy + ptrX * (isDash ? 0.62 : (coarse ? 0.55 : 0.85));
        rx += (targRx - rx) * (reduce ? 1 : 0.07);
        ry += (targRy - ry) * (reduce ? 1 : 0.07);
        lx += (-0.45 + ptrX * 0.75 - lx) * (reduce ? 1 : 0.08);
        ly += (-0.38 + ptrY * 0.65 - ly) * (reduce ? 1 : 0.08);
        const L = norm([lx, ly, 0.88]);

        ctx.clearRect(0, 0, w, h);
        ctx.save();
        ctx.globalAlpha = stageOp;

        const aura = ctx.createRadialGradient(cx, cy, scale * 0.1, cx, cy, scale * 2.25);
        aura.addColorStop(0, `rgba(128,82,255,${(0.17 + pulseBoost * 0.14).toFixed(3)})`);
        aura.addColorStop(0.5, "rgba(21,132,110,0.06)");
        aura.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = aura;
        ctx.fillRect(0, 0, w, h);

        drawRefraction(ctx, cx, cy, scale, rx - 0.4, ry + 0.46);

        const outerMesh = buildMorphMesh(morph, false);
        const innerMesh = buildMorphMesh(morph, true);
        const out = projectMesh(outerMesh, rx, ry, -0.16 + morph * 0.12, cx, cy, scale, 4.5, floatY);
        const core = projectMesh(innerMesh, -rx * 0.85, ry * 1.25 + 0.6, 0.22, cx, cy, scale, 4.5, floatY);

        drawMeshFaces(ctx, innerMesh, core.rv, core.pv, L, true, cx, cy);
        drawMeshEdges(ctx, innerMesh, core.pv, true);
        drawMeshFaces(ctx, outerMesh, out.rv, out.pv, L, false, cx, cy);
        drawMeshEdges(ctx, outerMesh, out.pv, false);
        if (!isDash) drawSatellites(ctx, cx, cy + floatY * scale, scale, morph, dpr);

        const moteCap = isDash ? 8 : motes.length;
        for (let i = 0; i < moteCap; i++) {
          const m = motes[i];
          const ang = m.a + t * m.sp * (reduce ? 0 : 1);
          const mp = rotVec([Math.cos(ang) * m.rad, m.y, Math.sin(ang) * m.rad], rx * 0.4 + m.tilt, ry * 0.3, 0);
          const p = 4.5 / (4.5 - mp[2]);
          const sx = cx + mp[0] * scale * p, sy = cy + (mp[1] + floatY) * scale * p;
          tri(ctx, sx, sy, m.r * dpr * p * (isDash ? 0.52 : 1), ang * 1.6, m.col, mp[2] > 0 ? 0.72 : 0.24, 1.1 * dpr);
        }

        ctx.restore();
      }

      if (actx && amb) {
        const appMode = !loginVisible && appEl && !appEl.classList.contains("hide");
        const ambDim = appMode ? 0.62 : 1;
        const aw = amb.width, ah = amb.height;
        actx.clearRect(0, 0, aw, ah);

        // Subtle drifting nebula glow (Opsi 2 blend)
        const n1x = aw * (0.24 + Math.sin(t * 0.0032) * 0.08);
        const n1y = ah * (0.28 + Math.cos(t * 0.0026) * 0.08);
        const g1 = actx.createRadialGradient(n1x, n1y, 0, n1x, n1y, Math.max(aw, ah) * 0.48);
        g1.addColorStop(0, `rgba(128,82,255,${(0.075 * ambDim).toFixed(3)})`);
        g1.addColorStop(1, "rgba(0,0,0,0)");
        actx.fillStyle = g1;
        actx.fillRect(0, 0, aw, ah);

        const n2x = aw * (0.76 + Math.cos(t * 0.0028) * 0.08);
        const n2y = ah * (0.72 + Math.sin(t * 0.0035) * 0.08);
        const g2 = actx.createRadialGradient(n2x, n2y, 0, n2x, n2y, Math.max(aw, ah) * 0.45);
        g2.addColorStop(0, `rgba(21,132,110,${(0.065 * ambDim).toFixed(3)})`);
        g2.addColorStop(1, "rgba(0,0,0,0)");
        actx.fillStyle = g2;
        actx.fillRect(0, 0, aw, ah);

        // Drifting particles + constellation links (Opsi 1)
        const sy = window.scrollY || 0;
        const coords = [];
        for (const p of ambPts) {
          if (!reduce) {
            p.x = (p.x + p.vx * dtStep + 1) % 1;
            p.y = (p.y + p.vy * dtStep + 1) % 1;
          }
          const px = p.x * aw;
          const py = ((p.y - sy * p.depth) % 1 + 1) % 1 * ah;
          coords.push([px, py, p]);
        }

        const maxDist = (coarse ? 92 : 132) * dpr;
        const maxDist2 = maxDist * maxDist;
        actx.lineWidth = 0.85 * dpr;
        for (let i = 0; i < coords.length; i++) {
          const [ax, ay] = coords[i];
          for (let j = i + 1; j < coords.length; j++) {
            const [bx, by] = coords[j];
            const dx = ax - bx, dy = ay - by;
            const d2 = dx * dx + dy * dy;
            if (d2 < maxDist2) {
              const alpha = (1 - Math.sqrt(d2) / maxDist) * 0.14 * ambDim;
              actx.strokeStyle = `rgba(128,82,255,${alpha.toFixed(3)})`;
              actx.beginPath();
              actx.moveTo(ax, ay);
              actx.lineTo(bx, by);
              actx.stroke();
            }
          }
        }

        for (const [px, py, p] of coords) {
          const tw = reduce ? 1 : 0.78 + Math.sin(t * 0.025 + p.ph) * 0.22;
          if (p.isDot) {
            actx.save();
            actx.globalAlpha = p.op * ambDim * tw;
            actx.fillStyle = p.col;
            actx.beginPath();
            actx.arc(px, py, p.r * dpr * 0.65, 0, Math.PI * 2);
            actx.fill();
            actx.restore();
          } else {
            tri(actx, px, py, p.r * dpr * 0.65, p.rot + t * p.vr, p.col, p.op * ambDim * tw, p.lw);
          }
        }
      }
      t += dtStep;
    }

    function tick(now) {
      const loginVisible = !loginEl || !loginEl.classList.contains("hide");
      const appVisible = appEl && !appEl.classList.contains("hide");
      if (document.hidden || (!loginVisible && !appVisible)) {
        raf = 0;
        return;
      }
      const dtStep = Math.min(2.5, Math.max(0.4, (now - lastTs) / 16.667));
      lastTs = now;
      draw(dtStep);
      raf = requestAnimationFrame(tick);
    }

    draw(1);
    const ensureRunning = () => {
      if (!reduce && !document.hidden && !raf) {
        lastTs = performance.now();
        raf = requestAnimationFrame(tick);
      }
    };
    if (!reduce) {
      raf = requestAnimationFrame((now) => { lastTs = now; tick(now); });
      document.addEventListener("visibilitychange", ensureRunning);
      window.addEventListener("pageshow", ensureRunning, { passive: true });
      window.addEventListener("resize", ensureRunning, { passive: true });
      const obs = new MutationObserver(ensureRunning);
      if (loginEl) obs.observe(loginEl, { attributes: true, attributeFilter: ["class"] });
      if (appEl) obs.observe(appEl, { attributes: true, attributeFilter: ["class"] });
    }
  }

  initReveals();
  initPrism3D();
})();
