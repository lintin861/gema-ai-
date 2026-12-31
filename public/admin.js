const dashboardStatus = document.getElementById("dashboardStatus");
const page = document.documentElement.dataset.page;

function formatDate(value) {
    return value ? new Date(value).toLocaleString() : "—";
}

function formatDeviceType(value) {
    return value === "Desktop" ? "Computer (desktop/laptop)" : value || "";
}

function addText(parent, tagName, text, className) {
    const element = document.createElement(tagName);
    element.textContent = text || "";
    if (className) {
        element.className = className;
    }
    parent.appendChild(element);
    return element;
}

function setTableEmpty(tbody, columnCount, message) {
    const row = tbody.insertRow();
    const cell = row.insertCell();
    cell.colSpan = columnCount;
    cell.className = "empty-row";
    cell.textContent = message;
}

function renderOverview(data) {
    const stats = data.stats;
    document.getElementById("userTotal").textContent = Number(stats.users.total).toLocaleString();
    document.getElementById("userRecent").textContent = `${stats.users.new_last_7_days} new in the last 7 days`;
    document.getElementById("conversationTotal").textContent = Number(stats.conversations.total).toLocaleString();
    document.getElementById("conversationRecent").textContent = `${stats.conversations.active_last_24_hours} updated in the last 24 hours`;
    document.getElementById("activityTotal").textContent = Number(stats.activity.total).toLocaleString();
    document.getElementById("activityFailed").textContent = `${stats.activity.failed} failed requests · ${stats.activity.last_24_hours} in the last 24 hours`;
    document.getElementById("paymentPaid").textContent = Number(stats.payments.paid).toLocaleString();
    const revenue = Number(stats.payments.revenue).toLocaleString(undefined, {
        style: "currency",
        currency: "USD"
    });
    document.getElementById("paymentSummary").textContent = `${revenue} paid · ${stats.payments.pending} pending · ${stats.payments.failed} failed`;
}

function renderUsers(users, totalUsers) {
    const tbody = document.getElementById("userRows");
    tbody.replaceChildren();
    document.getElementById("userSummary").textContent = `${Number(totalUsers).toLocaleString()} total accounts · latest ${users.length}. IP and device details show the latest activity recorded.`;
    if (!users.length) {
        setTableEmpty(tbody, 6, "No accounts yet.");
        return;
    }
    for (const user of users) {
        const row = tbody.insertRow();
        row.insertCell().textContent = user.email;
        row.insertCell().textContent = formatDate(user.created_at);
        row.insertCell().textContent = formatDate(user.last_seen_at);
        row.insertCell().textContent = user.ip_address || "Not recorded yet";
        row.insertCell().textContent = user.browser || "Not recorded yet";
        const deviceType = formatDeviceType(user.device_type);
        row.insertCell().textContent = deviceType && user.platform
            ? `${deviceType} · ${user.platform}`
            : deviceType || user.platform || "Not recorded yet";
    }
}

function renderActivity(rows) {
    const tbody = document.getElementById("activityRows");
    tbody.replaceChildren();
    if (!rows.length) {
        setTableEmpty(tbody, 7, "No new activity has been logged yet.");
        return;
    }

    for (const activity of rows) {
        const row = tbody.insertRow();
        row.insertCell().textContent = formatDate(activity.created_at);
        row.insertCell().textContent = activity.email || "Deleted account";
        row.insertCell().textContent = activity.event_type.replaceAll("_", " ");
        const outcome = row.insertCell();
        outcome.textContent = activity.outcome;
        outcome.className = "outcome-" + activity.outcome;

        const contentCell = row.insertCell();
        const content = addText(contentCell, "div", activity.prompt, "event-copy");
        if (activity.response || activity.error_message) {
            const details = document.createElement("details");
            addText(details, "summary", activity.error_message ? "View response / error" : "View AI response");
            addText(details, "div", activity.response, "event-copy");
            if (activity.error_message) {
                addText(details, "div", "Error: " + activity.error_message, "event-copy outcome-failed");
            }
            content.appendChild(details);
        }

        row.insertCell().textContent = activity.ip_address || "Unavailable";
        const clientCell = row.insertCell();
        clientCell.textContent = [
            activity.browser,
            activity.platform,
            formatDeviceType(activity.device_type)
        ]
            .filter(Boolean)
            .join(" · ");
        if (activity.user_agent) {
            const details = document.createElement("details");
            addText(details, "summary", "Browser details");
            addText(details, "div", activity.user_agent, "event-copy");
            clientCell.appendChild(details);
        }
    }
}

function renderPayments(payments, stats) {
    document.getElementById("paymentPaid").textContent = Number(stats.paid).toLocaleString();
    document.getElementById("paymentPending").textContent = Number(stats.pending).toLocaleString();
    document.getElementById("paymentFailed").textContent = Number(stats.failed).toLocaleString();
    document.getElementById("paymentRevenue").textContent = Number(stats.revenue).toLocaleString(undefined, {
        style: "currency",
        currency: "USD"
    });

    const tbody = document.getElementById("paymentRows");
    tbody.replaceChildren();
    if (!payments.length) {
        setTableEmpty(tbody, 4, "No orders yet.");
        return;
    }
    for (const payment of payments) {
        const row = tbody.insertRow();
        row.insertCell().textContent = formatDate(payment.created_at);
        row.insertCell().textContent = payment.email;
        const status = row.insertCell();
        status.textContent = payment.status;
        status.className = payment.status === "paid" ? "outcome-success" : "outcome-failed";
        row.insertCell().textContent = Number(payment.amount).toLocaleString(undefined, {
            style: "currency",
            currency: payment.currency || "USD"
        });
    }
}

async function showConversation(id) {
    const detail = document.getElementById("conversationDetail");
    detail.hidden = false;
    detail.replaceChildren();
    addText(detail, "p", "Loading conversation…");
    try {
        const response = await fetch("/api/admin/conversations/" + encodeURIComponent(id));
        const data = await response.json();
        if (!response.ok) {
            throw new Error(data.error || "Could not load conversation.");
        }
        detail.replaceChildren();
        addText(detail, "h3", data.conversation.title);
        addText(detail, "p", `${data.conversation.email} · Updated ${formatDate(data.conversation.updatedAt)}`);
        for (const message of data.conversation.messages) {
            const block = document.createElement("div");
            block.className = "transcript-message";
            addText(block, "strong", message.role === "user" ? "User" : "GEMA AI");
            addText(block, "div", message.text);
            if (message.hasImage || message.hasVideo) {
                addText(block, "small", [
                    message.hasImage ? "Image generated" : "",
                    message.hasVideo ? "Video generated" : ""
                ].filter(Boolean).join(" · "));
            }
            detail.appendChild(block);
        }
        detail.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } catch (error) {
        detail.replaceChildren();
        addText(detail, "p", error.message, "outcome-failed");
    }
}

function renderConversations(conversations) {
    const list = document.getElementById("conversationList");
    list.replaceChildren();
    if (!conversations.length) {
        addText(list, "p", "No conversations yet.", "empty-row");
        return;
    }
    for (const conversation of conversations) {
        const row = document.createElement("div");
        row.className = "conversation-row";
        const description = document.createElement("div");
        addText(description, "span", conversation.title);
        addText(description, "small", `${conversation.email} · ${conversation.message_count} messages · ${formatDate(conversation.updated_at)}`);
        row.appendChild(description);
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = "View chat";
        button.addEventListener("click", () => showConversation(conversation.id));
        row.appendChild(button);
        list.appendChild(row);
    }
}

function renderPage(data) {
    if (page === "overview") {
        renderOverview(data);
    } else if (page === "users") {
        renderUsers(data.recentUsers, data.stats.users.total);
    } else if (page === "activity") {
        renderActivity(data.recentActivity);
    } else if (page === "payments") {
        renderPayments(data.recentPayments, data.stats.payments);
    } else if (page === "conversations") {
        renderConversations(data.recentConversations);
    }
}

async function loadDashboard() {
    try {
        const response = await fetch("/api/admin/overview", { cache: "no-store" });
        const data = await response.json();
        if (response.status === 401) {
            window.location.replace("/login.html?next=" + encodeURIComponent(window.location.pathname));
            return;
        }
        if (!response.ok) {
            throw new Error(data.error || "Could not load this admin page.");
        }
        renderPage(data);
        dashboardStatus.textContent = "";
    } catch (error) {
        dashboardStatus.textContent = error.message;
        dashboardStatus.classList.add("error");
    }
}

for (const link of document.querySelectorAll("[data-page-link]")) {
    if (link.dataset.pageLink === page) {
        link.setAttribute("aria-current", "page");
    }
}

document.getElementById("logoutButton").addEventListener("click", async () => {
    try {
        const response = await fetch("/api/auth/logout", { method: "POST" });
        const data = await response.json();
        if (!response.ok) {
            throw new Error(data.error || "Could not sign out.");
        }
        window.location.assign("/");
    } catch (error) {
        dashboardStatus.textContent = error.message;
        dashboardStatus.classList.add("error");
    }
});

loadDashboard();
