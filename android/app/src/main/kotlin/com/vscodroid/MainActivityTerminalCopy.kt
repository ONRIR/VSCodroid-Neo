package com.vscodroid

/**
 * VSCodroid Neo: long press in the terminal selects and copies text (added in this fork).
 *
 * - Hold a finger still on terminal text for about 0.45 s: the word under it is selected and the phone
 *   vibrates a little. Keep the same finger moving before lifting to stretch the selection.
 * - Lift the finger: the selection is copied, and "Copied" is shown for a moment.
 * - Three quick taps in the same place: the line is selected and copied.
 * - A finger that moves before 0.45 s is an ordinary scroll and is left alone.
 *
 * The terminal (xterm.js) does its own selecting from mouse events, so this script turns the touch into the
 * same mouse events: a press with detail 2 selects a word, detail 3 a line, mouse moves with the button held
 * stretch it. Copy happens when the finger lifts because the WebView only allows clipboard writes shortly
 * after a real touch end. The copy asks VS Code's own "Copy Selection" (Ctrl+Shift+C) first and, if the terminal
 * input is already focused, the browser copy command as a second try. No VS Code source is patched.
 * Not run on a device when written: it cannot be tested on a computer.
 */
internal fun MainActivity.injectTerminalCopy() {
    webView?.evaluateJavascript(
        """
        (function() {
            if (window.__neoTermCopy) return;
            window.__neoTermCopy = true;
            var HOLD_MS = 450, MOVE_TOL = 8, TAP_MS = 420, TAP_TOL = 28;
            var press = null;   // finger down, waiting to see if it is a long press
            var drag = null;    // long press fired, selection in progress
            var taps = [];
            var swallowMenu = 0;

            function termOf(t) { return t && t.closest ? t.closest('.xterm') : null; }
            function touchOf(list, id) {
                for (var i = 0; i < list.length; i++) if (list[i].identifier === id) return list[i];
                return null;
            }
            function mouse(type, target, x, y, detail, buttons) {
                var ev = new MouseEvent(type, {
                    bubbles: true, cancelable: true, view: window, clientX: x, clientY: y,
                    screenX: x, screenY: y, button: 0, buttons: buttons, detail: detail
                });
                target.dispatchEvent(ev);
            }
            function targetAt(term, x, y) {
                var el = document.elementFromPoint(x, y);
                return (el && term.contains(el)) ? el : (term.querySelector('.xterm-screen') || term);
            }
            function toast(text) {
                var d = document.getElementById('neo-term-toast');
                if (!d) {
                    d = document.createElement('div');
                    d.id = 'neo-term-toast';
                    d.style.cssText = 'position:fixed;left:50%;bottom:90px;transform:translateX(-50%);padding:8px 16px;' +
                        'border-radius:16px;background:#222;color:#fff;font:14px sans-serif;z-index:2147483001;' +
                        'pointer-events:none;opacity:0;transition:opacity .15s';
                    document.body.appendChild(d);
                }
                d.textContent = text;
                d.style.opacity = '1';
                clearTimeout(d.__t);
                d.__t = setTimeout(function() { d.style.opacity = '0'; }, 1200);
            }
            function copySelection(term) {
                var area = term.querySelector('textarea.xterm-helper-textarea') || document.activeElement;
                // VS Code's own copy-selection keybinding.
                try {
                    var opts = { key: 'C', code: 'KeyC', keyCode: 67, which: 67, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true, composed: true };
                    var tgt = area || term;
                    tgt.dispatchEvent(new KeyboardEvent('keydown', opts));
                    tgt.dispatchEvent(new KeyboardEvent('keyup', opts));
                } catch (err) {}
                // Second try, only when the terminal input already has focus (never focus it here: that raises the keyboard).
                try { if (area && document.activeElement === area) document.execCommand('copy'); } catch (err2) {}
                toast('Copied');
            }
            function cancelPress() {
                if (press && press.timer) clearTimeout(press.timer);
                press = null;
            }
            function firePress() {
                if (!press) return;
                var p = press;
                press = null;
                drag = { id: p.id, term: p.term, x: p.x, y: p.y, target: targetAt(p.term, p.x, p.y) };
                swallowMenu = Date.now() + 1500;
                try { if (navigator.vibrate) navigator.vibrate(15); } catch (err) {}
                mouse('mousedown', drag.target, p.x, p.y, 2, 1);   // detail 2: select the word
            }

            window.addEventListener('touchstart', function(e) {
                if (e.touches.length !== 1) { cancelPress(); if (drag) { drag = null; } return; }
                var t = e.touches[0];
                var term = termOf(e.target);
                if (!term) return;
                cancelPress();
                press = { id: t.identifier, x: t.clientX, y: t.clientY, term: term, timer: 0 };
                press.timer = setTimeout(firePress, HOLD_MS);
            }, { capture: true, passive: true });

            window.addEventListener('touchmove', function(e) {
                if (press) {
                    var t = touchOf(e.touches, press.id);
                    if (!t) { cancelPress(); return; }
                    if (Math.abs(t.clientX - press.x) > MOVE_TOL || Math.abs(t.clientY - press.y) > MOVE_TOL) cancelPress();
                    return;
                }
                if (drag) {
                    var d = touchOf(e.touches, drag.id);
                    if (!d) return;
                    e.preventDefault();
                    e.stopPropagation();
                    drag.x = d.clientX;
                    drag.y = d.clientY;
                    mouse('mousemove', document, d.clientX, d.clientY, 0, 1);
                }
            }, { capture: true, passive: false });

            function lifted(e) {
                if (drag) {
                    var d = drag;
                    drag = null;
                    mouse('mouseup', document, d.x, d.y, 2, 0);
                    e.preventDefault();
                    e.stopPropagation();
                    copySelection(d.term);
                    taps = [];
                    return;
                }
                if (e.type !== 'touchend') { cancelPress(); return; }
                var term = press ? press.term : null;
                var ct = e.changedTouches && e.changedTouches[0];
                cancelPress();
                if (!ct) return;
                term = term || termOf(e.target);
                if (!term) return;
                var now = Date.now();
                taps = taps.filter(function(k) { return now - k.t < TAP_MS && Math.abs(k.x - ct.clientX) < TAP_TOL && Math.abs(k.y - ct.clientY) < TAP_TOL; });
                taps.push({ t: now, x: ct.clientX, y: ct.clientY });
                if (taps.length >= 3) {
                    taps = [];
                    var tg = targetAt(term, ct.clientX, ct.clientY);
                    mouse('mousedown', tg, ct.clientX, ct.clientY, 3, 1);   // detail 3: select the line
                    mouse('mouseup', document, ct.clientX, ct.clientY, 3, 0);
                    copySelection(term);
                }
            }
            window.addEventListener('touchend', lifted, { capture: true, passive: false });
            window.addEventListener('touchcancel', function(e) {
                cancelPress();
                if (drag) { mouse('mouseup', document, drag.x, drag.y, 2, 0); drag = null; }
            }, true);

            // No system menu from the long press inside the terminal.
            window.addEventListener('contextmenu', function(e) {
                if (Date.now() < swallowMenu && termOf(e.target)) { e.preventDefault(); e.stopImmediatePropagation(); }
            }, true);
        })();
        """.trimIndent(),
        null
    )
}
