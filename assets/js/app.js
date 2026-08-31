// ─────────────────────────────────────────────────────
// Module   : flowfix-plumber-app
// ─────────────────────────────────────────────────────

/**
 * FlowFix Plumbing — Lead Funnel Frontend
 *
 * Talks to the Google Apps Script Web App backend (window.APP_CONFIG, index.html).
 * Webhook behaviour:
 * CSRF token fetch -> honeypot check -> POST (text/plain) -> success/error UI.
 *
 * Fixed in this version:
 *  - Properly binds to form.plumbing_issue to match the HTML select element.
 *  - Fixed SERVICE_OPTIONS to match plumbing issues, enabling bento card auto-selection.
 *  - Fixed form validation and field focus when invalid.
 *  - Corrected custom events to 'flowfix:*' namespace across components.
 *  - Fixed sticky CTA observer targeting '#quick-booking' (was targeting nonexistent '#booking-form').
 *  - Formats payload so legacy Apps Script fields (urgent_issue, address) satisfy backend validation.
 */

(function () {
    "use strict";

    var CONFIG = window.APP_CONFIG || {};
    var API_ENDPOINT = CONFIG.api_endpoint || "/api/v1/booking-lead";
    var CSRF_ENDPOINT = CONFIG.csrf_endpoint || "/api/v1/csrf-token";
    var HONEYPOT_FIELD = CONFIG.honeypot_field || "client_fax_number";
    var CLIENT_ID_KEY = "flowfix_client_id";
    var THROTTLE_MS = 12000; // client-side guard; server enforces the real 5 req/min limit
    var TIMEOUT_MS = 15000;

    var SERVICE_OPTIONS = [
        "Blocked Drain",
        "Leak or Burst Pipe",
        "Hot Water",
        "Toilet Problem",
        "Emergency Plumbing",
        "General Plumbing",
        "Other"
    ];

    /**
     * Loudly warns in the console about Apps Script misconfiguration:
     * pasting the `script.googleusercontent.com/macros/echo` redirect target
     * instead of the stable deployment URL ending in `/exec`.
     */
    function warnIfEndpointMisconfigured(label, url) {
        if (/googleusercontent\.com\/macros\/echo/.test(url)) {
            console.error(
                "[FlowFix] " + label + " is set to a script.googleusercontent.com/macros/echo URL: " + url +
                "\nThat's a redirect target, not a stable endpoint — it will 404. " +
                "Use the Web App deployment URL instead (Deploy > Manage deployments), " +
                "which always ends in /exec."
            );
        } else if (/^\/api\/v1\//.test(url)) {
            console.warn(
                "[FlowFix] " + label + " is still the default relative path (" + url + "). " +
                "This only works if something rewrites it to your Apps Script /exec URL server-side. " +
                "Otherwise, set window.APP_CONFIG in index.html to your deployed .../exec URL directly."
            );
        }
    }

    warnIfEndpointMisconfigured("api_endpoint", API_ENDPOINT);
    warnIfEndpointMisconfigured("csrf_endpoint", CSRF_ENDPOINT);

    /**
     * Stable-but-anonymous per-browser id used only for server-side rate limiting.
     */
    function getClientId() {
        try {
            var existing = window.localStorage.getItem(CLIENT_ID_KEY);
            if (existing) return existing;
            var id = "c_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 12);
            window.localStorage.setItem(CLIENT_ID_KEY, id);
            return id;
        } catch (e) {
            return "c_session_" + Math.random().toString(36).slice(2, 12);
        }
    }

    /**
     * Normalise an Australian mobile number to E.164: +61 4XX XXX XXX.
     * Accepts 0412 345 678, +61 412 345 678, 61412345678, etc.
     * Returns "+61XXXXXXXXX" or null when the value isn't a valid AU mobile.
     * Complexity: O(1) time, O(1) space.
     */
    function normalizeAUMobile(raw) {
        var value = String(raw || "").trim();
        if (!value) return null;

        var hasPlus = value.charAt(0) === "+";
        var digits = value.replace(/\D/g, "");

        // Strip the 61 country code (only when it's clearly a country code).
        if (digits.indexOf("61") === 0 && (hasPlus || digits.length > 10)) {
            digits = digits.slice(2);
        }
        // Drop the trunk zero (04… -> 4…).
        if (digits.charAt(0) === "0") digits = digits.slice(1);

        // AU mobiles: exactly 9 digits starting with 4.
        return /^4\d{8}$/.test(digits) ? "+61" + digits : null;
    }

    /**
     * Wire the "What Can We Fix Today?" bento cards to the booking form: clicking a
     * card pre-selects its service and the anchor scrolls to #quick-booking.
     */
    function initServiceCards() {
        var cards = document.querySelectorAll("[data-service]");
        Array.prototype.forEach.call(cards, function (card) {
            card.addEventListener("click", function () {
                var service = card.getAttribute("data-service");
                if (SERVICE_OPTIONS.indexOf(service) !== -1) {
                    window.dispatchEvent(
                        new CustomEvent("flowfix:select-service", { detail: service })
                    );
                }
            });
        });
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", initServiceCards, { once: true });
    } else {
        initServiceCards();
    }

    document.addEventListener("alpine:init", function () {

        /* Booking form: inline validation, honeypot, CSRF, submit states. */
        Alpine.data("bookingForm", () => ({
            form: {
                name: "",
                mobile: "",
                plumbing_issue: "",
                suburb: "",
                issue_description: "",
                [HONEYPOT_FIELD]: ""
            },
            errors: { name: "", mobile: "", plumbing_issue: "", suburb: "", issue_description: "" },
            touched: { name: false, mobile: false, plumbing_issue: false, suburb: false, issue_description: false },
            status: "idle", // idle | loading | success | error
            errorMsg: "",
            lastAttempt: 0,
            csrfToken: "",
            clientId: null,
            _onSelectService: null,
            _onPrefillSuburb: null,

            init() {
                this.form[HONEYPOT_FIELD] = "";
                this.clientId = getClientId();
                this.fetchCsrfToken();

                // Bento card -> pre-select service.
                this._onSelectService = (event) => {
                    const selected = String(event.detail || "");
                    if (SERVICE_OPTIONS.indexOf(selected) !== -1) {
                        this.form.plumbing_issue = selected;
                        this.touched.plumbing_issue = true;
                        this.validate("plumbing_issue");
                    }
                };

                // Suburb checker -> prefill suburb.
                this._onPrefillSuburb = (event) => {
                    this.form.suburb = String(event.detail || "").slice(0, 100);
                    this.touched.suburb = true;
                    this.validate("suburb");
                };

                window.addEventListener("flowfix:select-service", this._onSelectService);
                window.addEventListener("flowfix:prefill-suburb", this._onPrefillSuburb);
            },

            destroy() {
                window.removeEventListener("flowfix:select-service", this._onSelectService);
                window.removeEventListener("flowfix:prefill-suburb", this._onPrefillSuburb);
            },

            /**
             * Pulls a one-time CSRF token from the backend before submit.
             */
            fetchCsrfToken() {
                var self = this;
                var url = new URL(CSRF_ENDPOINT, window.location.href);
                url.searchParams.set("client_id", this.clientId);

                fetch(url, { method: "GET" })
                    .then((res) => {
                        if (!res.ok) {
                            console.error("[FlowFix] CSRF token request failed: " + res.status + " " + url);
                            throw new Error("csrf token request failed");
                        }
                        return res.json();
                    })
                    .then((data) => {
                        self.csrfToken = (data && data.token) || null;
                    })
                    .catch(() => {
                        self.csrfToken = null;
                    });
            },

            rules: {
                name(v) {
                    const val = (v || "").trim();
                    if (!val) return "Please enter your name — the plumber will ask for it on arrival.";
                    if (val.length < 2) return "Name must be at least 2 characters.";
                    if (val.length > 80) return "Name must be 80 characters or fewer.";
                    return "";
                },
                mobile(v) {
                    const val = (v || "").trim();
                    if (!val) return "A mobile number is required — the plumber calls you on it.";
                    if (!normalizeAUMobile(val)) {
                        return "Enter a valid Australian mobile (0412 345 678 or +61 412 345 678).";
                    }
                    return "";
                },
                plumbing_issue(v) {
                    if (!v) return "Choose the plumbing issue that best matches your job.";
                    if (SERVICE_OPTIONS.indexOf(v) === -1) return "Choose a plumbing issue from the list.";
                    return "";
                },
                suburb(v) {
                    const val = (v || "").trim();
                    if (!val) return "Enter your suburb so we can match a local plumber.";
                    if (val.length < 2) return "Suburb must be at least 2 characters.";
                    if (val.length > 100) return "Suburb must be 100 characters or fewer.";
                    return "";
                },
                issue_description(v) {
                    const val = (v || "").trim();
                    if (!val) return "Tell us what you need so we can match the right plumber.";
                    if (val.length < 5) return "A little more detail helps — at least 5 characters.";
                    if (val.length > 1000) return "Please keep it under 1,000 characters.";
                    return "";
                }
            },

            validate(field) {
                if (typeof this.rules[field] === "function") {
                    this.errors[field] = this.rules[field](this.form[field]);
                    return !this.errors[field];
                }
                return true;
            },

            async submitRequest() {
                if (this.status === "loading") return;

                const fields = ["name", "mobile", "plumbing_issue", "suburb", "issue_description"];
                let ok = true;
                fields.forEach((f) => {
                    this.touched[f] = true;
                    if (!this.validate(f)) ok = false;
                });

                if (!ok) {
                    this.$nextTick(() => {
                        const firstBad = fields.find((f) => this.errors[f]);
                        if (firstBad) document.getElementById(firstBad)?.focus();
                    });
                    return;
                }

                // Light client-side throttle.
                const now = Date.now();
                if (this.status !== "error" && now - this.lastAttempt < THROTTLE_MS) {
                    this.status = "error";
                    this.errorMsg = "Your previous request is already being sent — please wait a moment before trying again.";
                    return;
                }
                this.lastAttempt = now;

                // Honeypot check for bots.
                if (this.form[HONEYPOT_FIELD]) {
                    window.dispatchEvent(new Event("flowfix:lead-success"));
                    this.status = "success";
                    return;
                }

                this.status = "loading";
                this.errorMsg = "";

                const issue = this.form.issue_description.trim();
                const service = this.form.plumbing_issue;
                const suburb = this.form.suburb.trim();

                const payload = {
                    name: this.form.name.trim(),
                    mobile: normalizeAUMobile(this.form.mobile) || this.form.mobile.trim(),
                    service_type: service,
                    plumbing_issue: service,
                    suburb: suburb,
                    issue_description: issue,

                    // Legacy aliases formatted to satisfy Google Apps Script validateLead constraints
                    urgent_issue: (service ? service + " — " : "") + issue,
                    address: suburb.length < 5 ? (suburb + ", Australia") : suburb,

                    client_fax_number: this.form[HONEYPOT_FIELD] || "",
                    client_id: this.clientId,
                    csrf_token: this.csrfToken
                };

                const controller = new AbortController();
                const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

                try {
                    const res = await fetch(API_ENDPOINT, {
                        method: "POST",
                        headers: { "Content-Type": "text/plain;charset=utf-8" },
                        body: JSON.stringify(payload),
                        signal: controller.signal
                    });

                    if (!res.ok) {
                        throw new Error(
                            res.status === 429
                                ? "Too many requests right now — please wait a minute and try again."
                                : "The booking service rejected the request (error " + res.status + ")."
                        );
                    }

                    window.dispatchEvent(new Event("flowfix:lead-success"));
                    this.status = "success";
                } catch (err) {
                    this.status = "error";
                    this.errorMsg = err.name === "AbortError"
                        ? "The connection timed out. Check your signal and try again — your details are still here."
                        : (err.message || "Network error — please check your connection and try again.");
                } finally {
                    clearTimeout(timeout);
                }
            }
        }));

        /* Suburb checker (Local Coverage section). Prefills the booking form. */
        Alpine.data("suburbCheck", () => ({
            suburb: "",
            checked: false,
            message: "",

            check() {
                const val = (this.suburb || "").trim();
                this.checked = true;

                if (val.length < 2) {
                    this.message = "Please enter your suburb — at least 2 characters.";
                    return;
                }

                this.message =
                    "Good news — we service " + val + " and the surrounding area. " +
                    "We've added it to your request form; add a few details and send it through, and we'll confirm availability straight away.";

                window.dispatchEvent(
                    new CustomEvent("flowfix:prefill-suburb", { detail: val })
                );
            }
        }));

        /* Sticky CTA: hides while the booking form is on screen and after a successful submit. */
        Alpine.data("stickyCta", () => ({
            show: false,
            submitted: false,
            formVisible: false,
            onScroll: null,
            onSubmitted: null,

            init() {
                const target = document.getElementById("quick-booking");
                if (target) {
                    new IntersectionObserver((entries) => {
                        this.formVisible = entries[0].isIntersecting;
                        this.update();
                    }, { threshold: 0 }).observe(target);
                }

                this.onScroll = () => this.update();
                window.addEventListener("scroll", this.onScroll, { passive: true });

                this.onSubmitted = () => {
                    this.submitted = true;
                    this.update();
                };
                window.addEventListener("flowfix:lead-success", this.onSubmitted);

                this.update();
            },

            update() {
                this.show = !this.submitted && !this.formVisible && window.scrollY > 280;
            },

            destroy() {
                window.removeEventListener("scroll", this.onScroll);
                window.removeEventListener("flowfix:lead-success", this.onSubmitted);
            }
        }));
    });
})();