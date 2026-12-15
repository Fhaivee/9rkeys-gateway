// Shared interactive 3D Glassmorphic Triangular Prism & scroll-reveal driver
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
    const cv = document.getElementById("heroCanvas");
    const amb = document.getElementById("ambientCanvas");
    const loginEl = document.getElementById("login");
    if (!cv) return;
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    const actx = amb ? amb.getContext("2d") : null;
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const coarse = matchMedia("(hover: none), (pointer: coarse)").matches;

    function makePrism(rad, halfH, inv = false) {
      const verts = [];
      const s = inv ? -1 : 1;
      for (const y of [-halfH, halfH]) {
        for (let k = 0; k < 3; k++) {
          const a = (k * Math.PI * 2) / 3 - Math.PI / 2 + (inv ? Math.PI / 3 : 0);
          verts.push([Math.cos(a) * rad, y * s, Math.sin(a) * rad]);
        }
      }
      const faces = [
        { idx: [0, 2, 1] },
        { idx: [3, 4, 5] },
        { idx: [0, 1, 4, 3] },
        { idx: [1, 2, 5, 4] },
        { idx: [2, 0, 3, 5] },
      ];
      const edges = [[0, 1], [1, 2], [2, 0], [3, 4], [4, 5], [5, 3], [0, 3], [1, 4], [2, 5]];
      return { verts, faces, edges };
    }

    const outerPrism = makePrism(1.02, 1.18, false);
    const innerPrism = makePrism(0.46, 0.58, true);

    const motes = [];
    const moteCols = ["#8052ff", "#ffb829", "#28c4a4", "#38bdf8"];
    for (let i = 0; i < 24; i++) {
      const a = (i / 24) * Math.PI * 2;
      motes.push({
        a,
        rad: 1.38 + (i % 4) * 0.16,
        y: Math.sin(i * 2.1) * 0.75,
        tilt: ((i % 3) - 1) * 0.32,
        sp: 0.0035 + (i % 5) * 0.0008,
        r: 2.2 + (i % 3) * 1.1,
        col: moteCols[i % moteCols.length],
      });
    }

    const ambCols = ["#8052ff", "#ffb829", "#15846e", "#28c4a4", "#38bdf8"];
    const ambPts = [];
    for (let i = 0; i < 36; i++) {
      const fg = i < 4;
      ambPts.push({
        x: Math.random(),
        y: Math.random(),
        r: fg ? 11 + Math.random() * 14 : 2 + Math.random() * 3.2,
        rot: Math.random() * Math.PI * 2,
        vr: (Math.random() - 0.5) * 0.005,
        ph: Math.random() * Math.PI * 2,
        sp: 0.003 + Math.random() * 0.005,
        col: ambCols[i % ambCols.length],
        op: fg ? 0.15 + Math.random() * 0.10 : 0.11 + Math.random() * 0.16,
        lw: fg ? 2.3 : 1.0,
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

    let ptrX = 0, ptrY = 0, rx = 0.42, ry = -0.46, lx = -0.4, ly = -0.35, t = 0, raf = 0;
    if (!coarse && !reduce) {
      window.addEventListener("pointermove", (e) => {
        if (e.pointerType && e.pointerType !== "mouse") return;
        ptrX = (e.clientX / Math.max(1, innerWidth)) * 2 - 1;
        ptrY = (e.clientY / Math.max(1, innerHeight)) * 2 - 1;
      }, { passive: true });
    }

    function sizeHiDPI() {
      const rect = cv.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(300, Math.round((rect.width || 680) * dpr));
      const h = Math.max(260, Math.round((rect.height || 560) * dpr));
      if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
      if (amb) {
        const adpr = Math.min(dpr, 1.5);
        const aw = Math.round(innerWidth * adpr);
        const ah = Math.round(innerHeight * adpr);
        if (amb.width !== aw || amb.height !== ah) { amb.width = aw; amb.height = ah; }
      }
      return dpr;
    }

    function projectMesh(mesh, mRx, mRy, mRz, cx, cy, scale, fov, yOff) {
      const rv = mesh.verts.map((v) => rotVec(v, mRx, mRy, mRz));
      const pv = rv.map(([x, y, z]) => {
        const p = fov / (fov - z);
        return [cx + x * scale * p, cy + (y + yOff) * scale * p, z, p];
      });
      return { rv, pv };
    }

    function drawMeshFaces(mesh, rv, pv, L, isCore, cx, cy) {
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
          g.addColorStop(0, `rgba(128,82,255,${(0.14 + ndotl * 0.28).toFixed(3)})`);
          g.addColorStop(0.55, `rgba(40,196,164,${(0.08 + fresnel * 0.18).toFixed(3)})`);
          g.addColorStop(1, `rgba(255,184,41,${(0.10 + ndotl * 0.22).toFixed(3)})`);
        } else {
          const alphaBase = facing > 0 ? 0.055 : 0.025;
          const spec = Math.pow(ndotl, 3) * 0.24;
          g.addColorStop(0, `rgba(128,82,255,${(alphaBase + fresnel * 0.16).toFixed(3)})`);
          g.addColorStop(0.5, `rgba(255,255,255,${(0.02 + spec).toFixed(3)})`);
          g.addColorStop(1, `rgba(21,132,110,${(alphaBase + ndotl * 0.12).toFixed(3)})`);
        }
        ctx.fillStyle = g;
        ctx.fill();

        if (!isCore && facing > 0 && ndotl > 0.42) {
          ctx.save();
          ctx.clip();
          const sg = ctx.createLinearGradient(cx - 120, cy - 140, cx + 140, cy + 140);
          const sOp = ((ndotl - 0.42) * 0.34).toFixed(3);
          sg.addColorStop(0, "rgba(255,255,255,0)");
          sg.addColorStop(0.46, `rgba(255,255,255,${sOp})`);
          sg.addColorStop(0.54, "rgba(255,255,255,0)");
          ctx.fillStyle = sg;
          ctx.fill();
          ctx.restore();
        }
      }
    }

    function drawMeshEdges(mesh, pv, isCore) {
      ctx.save();
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      for (const [i, j] of mesh.edges) {
        const a = pv[i], b = pv[j];
        const front = (a[2] + b[2]) * 0.5 > 0;
        const g = ctx.createLinearGradient(a[0], a[1], b[0], b[1]);
        if (isCore) {
          g.addColorStop(0, "rgba(255,184,41,0.55)");
          g.addColorStop(1, "rgba(128,82,255,0.55)");
          ctx.lineWidth = 1.05;
          ctx.shadowBlur = 0;
        } else {
          const op = front ? 0.88 : 0.26;
          g.addColorStop(0, `rgba(255,255,255,${op})`);
          g.addColorStop(0.5, `rgba(128,82,255,${op})`);
          g.addColorStop(1, `rgba(40,196,164,${op})`);
          ctx.lineWidth = front ? 1.6 : 0.95;
          ctx.shadowColor = front ? "rgba(128,82,255,0.65)" : "transparent";
          ctx.shadowBlur = front ? 12 : 0;
        }
        ctx.strokeStyle = g;
        ctx.beginPath();
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
        ctx.stroke();
      }
      ctx.restore();
    }

    function drawRefraction(cx, cy, scale, tiltX, tiltY) {
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      const inX = cx - scale * 2.2, inY = cy - scale * 0.75 - tiltX * scale * 0.6;
      const hitX = cx - scale * 0.32, hitY = cy - scale * 0.05;
      const ig = ctx.createLinearGradient(inX, inY, hitX, hitY);
      ig.addColorStop(0, "rgba(255,255,255,0)");
      ig.addColorStop(0.8, "rgba(255,255,255,0.22)");
      ig.addColorStop(1, "rgba(255,255,255,0.48)");
      ctx.strokeStyle = ig;
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.moveTo(inX, inY);
      ctx.lineTo(hitX, hitY);
      ctx.stroke();

      const spectrum = [
        { col: "255,184,41", ang: 0.18, a: 0.22, w: 16 },
        { col: "40,196,164", ang: 0.28, a: 0.18, w: 18 },
        { col: "56,189,248", ang: 0.38, a: 0.17, w: 16 },
        { col: "128,82,255", ang: 0.49, a: 0.24, w: 22 },
      ];
      const exX = cx + scale * 0.24, exY = cy + scale * 0.04;
      const spread = 0.85 + Math.abs(tiltY) * 0.55;
      for (const band of spectrum) {
        const ang = (band.ang + tiltX * 0.22) * spread;
        const len = scale * 2.35;
        const tx = exX + Math.cos(ang) * len, ty = exY + Math.sin(ang) * len;
        const bg = ctx.createLinearGradient(exX, exY, tx, ty);
        bg.addColorStop(0, `rgba(${band.col},${band.a})`);
        bg.addColorStop(0.55, `rgba(${band.col},${(band.a * 0.42).toFixed(3)})`);
        bg.addColorStop(1, `rgba(${band.col},0)`);
        ctx.strokeStyle = bg;
        ctx.lineWidth = band.w * (scale / 140);
        ctx.beginPath();
        ctx.moveTo(exX, exY);
        ctx.lineTo(tx, ty);
        ctx.stroke();
      }
      ctx.restore();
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

    function draw() {
      const dpr = sizeHiDPI();
      const w = cv.width, h = cv.height;
      const cx = w * 0.5, cy = h * 0.5;
      const scale = Math.min(w, h) * 0.24;
      const floatY = reduce ? 0 : Math.sin(t * 0.022) * 0.075;

      const idleRx = 0.40 + (reduce ? 0 : Math.sin(t * 0.013) * 0.11);
      const idleRy = -0.46 + (reduce ? 0 : t * 0.0055);
      const targRx = coarse || reduce ? idleRx : idleRx + ptrY * 0.48;
      const targRy = coarse || reduce ? idleRy : idleRy + ptrX * 0.85;
      rx += (targRx - rx) * (reduce ? 1 : 0.065);
      ry += (targRy - ry) * (reduce ? 1 : 0.065);
      lx += (-0.45 + ptrX * 0.75 - lx) * (reduce ? 1 : 0.08);
      ly += (-0.38 + ptrY * 0.65 - ly) * (reduce ? 1 : 0.08);
      const L = norm([lx, ly, 0.88]);

      ctx.clearRect(0, 0, w, h);

      const aura = ctx.createRadialGradient(cx, cy, scale * 0.1, cx, cy, scale * 2.2);
      aura.addColorStop(0, "rgba(128,82,255,0.16)");
      aura.addColorStop(0.5, "rgba(21,132,110,0.06)");
      aura.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = aura;
      ctx.fillRect(0, 0, w, h);

      drawRefraction(cx, cy, scale, rx - 0.4, ry + 0.46);

      const out = projectMesh(outerPrism, rx, ry, -0.16, cx, cy, scale, 4.5, floatY);
      const core = projectMesh(innerPrism, -rx * 0.85, ry * 1.25 + 0.6, 0.22, cx, cy, scale, 4.5, floatY);

      drawMeshFaces(innerPrism, core.rv, core.pv, L, true, cx, cy);
      drawMeshEdges(innerPrism, core.pv, true);
      drawMeshFaces(outerPrism, out.rv, out.pv, L, false, cx, cy);
      drawMeshEdges(outerPrism, out.pv, false);

      for (const m of motes) {
        const ang = m.a + t * m.sp * (reduce ? 0 : 1);
        const mp = rotVec([Math.cos(ang) * m.rad, m.y, Math.sin(ang) * m.rad], rx * 0.4 + m.tilt, ry * 0.3, 0);
        const p = 4.5 / (4.5 - mp[2]);
        const sx = cx + mp[0] * scale * p, sy = cy + (mp[1] + floatY) * scale * p;
        tri(ctx, sx, sy, m.r * dpr * p, ang * 1.6, m.col, mp[2] > 0 ? 0.72 : 0.24, 1.1 * dpr);
      }

      if (actx && amb) {
        actx.clearRect(0, 0, amb.width, amb.height);
        for (const p of ambPts) {
          const dx = reduce ? 0 : Math.sin(t * p.sp + p.ph) * 9;
          const dy = reduce ? 0 : Math.cos(t * p.sp + p.ph) * 9;
          tri(actx, p.x * amb.width + dx, p.y * amb.height + dy, p.r * dpr * 0.65, p.rot + t * p.vr, p.col, p.op, p.lw);
        }
      }
      t += 1;
    }

    function tick() {
      if (document.hidden || (loginEl && loginEl.classList.contains("hide"))) {
        raf = 0;
        return;
      }
      draw();
      raf = requestAnimationFrame(tick);
    }

    draw();
    if (!reduce) {
      raf = requestAnimationFrame(tick);
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden && !raf) raf = requestAnimationFrame(tick);
      });
      if (loginEl) {
        const obs = new MutationObserver(() => {
          if (!loginEl.classList.contains("hide") && !raf) raf = requestAnimationFrame(tick);
        });
        obs.observe(loginEl, { attributes: true, attributeFilter: ["class"] });
      }
    }
  }

  initReveals();
  initPrism3D();
})();
