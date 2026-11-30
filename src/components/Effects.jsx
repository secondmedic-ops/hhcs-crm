import { useEffect } from 'react';

// Four opt-in motion effects, mounted once for the whole app:
//   1. liquid cursor reveal   2. object click momentum   3. genie scroll   4. 3D product flip
// Everything is skipped for reduced-motion and touch users, and removed on unmount.
export default function Effects() {
  useEffect(() => {
    const root = document.documentElement;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const coarse = window.matchMedia('(hover: none)').matches;
    root.classList.add('fx');

    const cleanups = [];
    const listen = (target, type, fn, opts) => {
      target.addEventListener(type, fn, opts);
      cleanups.push(() => target.removeEventListener(type, fn, opts));
    };

    // 1. Liquid cursor reveal: a soft blob that trails the pointer and grows over interactive items.
    if (!coarse && !reduce) {
      const cur = document.createElement('div');
      cur.className = 'fx-cursor';
      document.body.appendChild(cur);
      let tx = -100, ty = -100, x = -100, y = -100, raf = 0;
      listen(window, 'mousemove', (e) => { tx = e.clientX; ty = e.clientY; cur.classList.add('on'); }, { passive: true });
      listen(window, 'mousedown', () => cur.classList.add('down'));
      listen(window, 'mouseup', () => cur.classList.remove('down'));
      listen(window, 'mouseover', (e) => {
        const t = e.target.closest('a,button,.btn,.card,.kpi,input,select,textarea,[role=button]');
        cur.classList.toggle('grow', !!t);
      }, { passive: true });
      const loop = () => {
        x += (tx - x) * 0.18; y += (ty - y) * 0.18;
        cur.style.transform = `translate3d(${x - 13}px, ${y - 13}px, 0)`;
        raf = requestAnimationFrame(loop);
      };
      raf = requestAnimationFrame(loop);
      cleanups.push(() => { cancelAnimationFrame(raf); cur.remove(); });
    }

    // 2. Object click momentum: the clicked control is nudged along the cursor travel, then springs back.
    if (!reduce) {
      listen(window, 'click', (e) => {
        const el = e.target.closest('.btn,button,a,[role=button]');
        if (!el) return;
        const dx = e.clientX - (el._lx ?? e.clientX);
        const dy = e.clientY - (el._ly ?? e.clientY);
        el._lx = e.clientX; el._ly = e.clientY;
        const mx = Math.max(-22, Math.min(22, dx * 0.6));
        const my = Math.max(-22, Math.min(22, dy * 0.6 || 6));
        el.animate([
          { transform: 'translate(0,0) scale(1)' },
          { transform: `translate(${mx}px, ${my}px) scale(0.97)`, offset: 0.35 },
          { transform: 'translate(0,0) scale(1)' },
        ], { duration: 430, easing: 'cubic-bezier(.22,1.2,.36,1)' });
      }, true);
    }

    // 3. Genie scroll: panels rise into view. Content is never hidden (transform only), and a
    // safety net reveals everything shortly after load so a missed observer can never blank the page.
    let io = null;
    if (!reduce && 'IntersectionObserver' in window) {
      io = new IntersectionObserver((entries) => {
        for (const en of entries) if (en.isIntersecting) { en.target.classList.add('in'); io.unobserve(en.target); }
      }, { threshold: 0.15 });
      const seen = new WeakSet();
      let queued = false;
      const scan = () => {
        queued = false;
        document.querySelectorAll('.panel').forEach((el) => {
          if (seen.has(el)) return;
          seen.add(el);
          el.classList.add('fx-genie');
          const r = el.getBoundingClientRect();
          if (r.top < window.innerHeight && r.bottom > 0) el.classList.add('in');
          else io.observe(el);
        });
      };
      const schedule = () => { if (!queued) { queued = true; requestAnimationFrame(scan); } };
      scan();
      const mo = new MutationObserver(schedule);
      mo.observe(document.body, { childList: true, subtree: true });
      const safety = setTimeout(() => {
        document.querySelectorAll('.fx-genie:not(.in)').forEach((el) => el.classList.add('in'));
      }, 1500);
      cleanups.push(() => { clearTimeout(safety); io.disconnect(); mo.disconnect(); });
    }

    // 4. 3D product flip: cards and KPI tiles tilt toward the pointer and flip on click.
    if (!reduce) {
      listen(window, 'mousemove', (e) => {
        const el = e.target.closest('.card,.kpi');
        if (!el) return;
        const r = el.getBoundingClientRect();
        const px = (e.clientX - r.left) / r.width - 0.5;
        const py = (e.clientY - r.top) / r.height - 0.5;
        el.classList.add('fx-tilt');
        el.style.transform = `perspective(900px) rotateY(${px * 8}deg) rotateX(${-py * 8}deg)`;
      }, { passive: true });
      listen(window, 'mouseout', (e) => {
        const el = e.target.closest('.card,.kpi');
        if (el) el.style.transform = '';
      }, { passive: true });
      listen(window, 'click', (e) => {
        const el = e.target.closest('.card,.kpi');
        if (!el) return;
        el.animate([
          { transform: 'perspective(900px) rotateY(0deg)' },
          { transform: 'perspective(900px) rotateY(360deg)' },
        ], { duration: 720, easing: 'cubic-bezier(.22,1,.36,1)' });
      }, true);
    }

    return () => {
      root.classList.remove('fx');
      cleanups.forEach((fn) => fn());
    };
  }, []);

  return null;
}