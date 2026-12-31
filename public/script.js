const chatForm = document.getElementById("chatForm");
const chatInput = document.getElementById("chatInput");
const chatSendButton = document.getElementById("chatSendButton");
const chatMessages = document.getElementById("chatMessages");
const chatQuotaLabel = document.getElementById("chatQuota");
const chatAccessMessage = document.getElementById("chatAccessMessage");
const userEmail = document.getElementById("userEmail");
const logoutButton = document.getElementById("logoutButton");
const upgradeLink = document.getElementById("upgradeLink");
const adminLink = document.getElementById("adminLink");
const newChatButton = document.getElementById("newChatButton");
const recentChats = document.getElementById("recentChats");
const recentStatus = document.getElementById("recentStatus");
const conversationTitle = document.getElementById("conversationTitle");

let currentUser = null;
let chatQuota = null;
let chatPending = false;
let currentConversationId = null;

function redirectToLogin() {
    const nextPage = window.location.pathname + window.location.search;
    window.location.replace("/login.html?next=" + encodeURIComponent(nextPage));
}

function renderChatControls() {
    const hasUser = Boolean(currentUser);
    const hasQuota = Boolean(chatQuota);
    const unlimited = hasQuota && chatQuota.unlimited;
    const limitReached = hasQuota && !unlimited && chatQuota.remaining === 0;
    upgradeLink.hidden = unlimited;
    logoutButton.hidden = !hasUser;
    chatInput.disabled = !hasUser || !hasQuota || limitReached || chatPending;
    chatSendButton.disabled = chatInput.disabled;
    newChatButton.disabled = !hasUser || chatPending;

    if (!hasUser) {
        chatAccessMessage.textContent = "Sign in to start chatting.";
        chatQuotaLabel.textContent = "";
    } else if (!hasQuota) {
        chatAccessMessage.textContent = "Loading your chat access...";
        chatQuotaLabel.textContent = "";
    } else if (unlimited) {
        chatAccessMessage.textContent = "Your one-time purchase includes unlimited chat.";
    } else if (limitReached) {
        const resetTime = chatQuota.resetsAt
            ? new Date(chatQuota.resetsAt).toLocaleString()
            : "soon";
        chatAccessMessage.textContent = "You have used all 100 free prompts. Your limit resets " + resetTime + ".";
    } else {
        chatAccessMessage.textContent = "You can send " + chatQuota.remaining + " more free prompts.";
    }
}

function setUser(user, isAdmin = false) {
    currentUser = user;
    chatQuota = null;
    userEmail.hidden = !user;
    userEmail.textContent = user ? user.email : "";
    if (adminLink) {
        adminLink.hidden = !isAdmin;
    }
    renderChatControls();
}

function updateChatQuota(usage) {
    chatQuota = usage;
    if (usage.unlimited) {
        chatQuotaLabel.textContent = "Unlimited chat access";
    } else if (usage.used === 0) {
        chatQuotaLabel.textContent = usage.limit + " free prompts. The 72-hour timer starts with your first prompt.";
    }
    renderChatControls();
}

function clearConversation(message) {
    chatMessages.replaceChildren();
    const emptyState = document.createElement("p");
    emptyState.className = "chat-empty";
    emptyState.textContent = message || "What would you like to talk about?";
    chatMessages.appendChild(emptyState);
}

function appendChatMessage(message, role, imageUrl = null, videoUrl = null) {
    const emptyState = chatMessages.querySelector(".chat-empty");
    if (emptyState) {
        emptyState.remove();
    }

    const bubble = document.createElement("div");
    bubble.className = "chat-message chat-message-" + role;

    if (message) {
        const textEl = document.createElement("div");
        textEl.textContent = message;
        bubble.appendChild(textEl);
    }

    if (imageUrl) {
        const imgWrapper = document.createElement("div");
        imgWrapper.style.marginTop = message ? "10px" : "0";

        const img = document.createElement("img");
        img.src = imageUrl;
        img.alt = "Chat image";
        img.style.maxWidth = "100%";
        img.style.maxHeight = "360px";
        img.style.borderRadius = "12px";
        img.style.display = "block";
        imgWrapper.appendChild(img);

        if (role === "assistant") {
            const downloadLink = document.createElement("a");
            downloadLink.href = imageUrl;
            downloadLink.download = "gema-generated-image.png";
            downloadLink.textContent = "⬇ Download Image";
            downloadLink.style.display = "inline-block";
            downloadLink.style.marginTop = "6px";
            downloadLink.style.fontSize = "12px";
            downloadLink.style.color = "inherit";
            downloadLink.style.opacity = "0.85";
            imgWrapper.appendChild(downloadLink);
        }

        bubble.appendChild(imgWrapper);
    }

    if (videoUrl) {
        const videoWrapper = document.createElement("div");
        videoWrapper.style.marginTop = message || imageUrl ? "10px" : "0";

        const video = document.createElement("video");
        video.src = videoUrl;
        video.controls = true;
        video.playsInline = true;
        video.style.maxWidth = "100%";
        video.style.borderRadius = "12px";
        video.style.display = "block";
        videoWrapper.appendChild(video);

        if (role === "assistant") {
            const downloadLink = document.createElement("a");
            downloadLink.href = videoUrl;
            downloadLink.download = "gema-generated-video.mp4";
            downloadLink.textContent = "⬇ Download Video";
            downloadLink.style.display = "inline-block";
            downloadLink.style.marginTop = "6px";
            downloadLink.style.fontSize = "12px";
            downloadLink.style.color = "inherit";
            downloadLink.style.opacity = "0.85";
            videoWrapper.appendChild(downloadLink);
        }

        bubble.appendChild(videoWrapper);
    }

    chatMessages.appendChild(bubble);
    chatMessages.scrollTop = chatMessages.scrollHeight;
}

async function readJson(response) {
    const data = await response.json();
    if (!response.ok) {
        throw new Error(data.error || "Request failed.");
    }
    return data;
}

async function loadChatQuota() {
    const data = await readJson(await fetch("/api/chat/quota"));
    updateChatQuota(data);
}

async function loadConversationList() {
    const data = await readJson(await fetch("/api/chat/conversations"));
    recentChats.replaceChildren();
    recentStatus.textContent = data.conversations.length ? "" : "Your recent chats will appear here.";

    for (const conversation of data.conversations) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "recent-chat";
        button.textContent = conversation.title;
        button.title = conversation.title;
        button.dataset.conversationId = conversation.id;
        button.classList.toggle("active", conversation.id === currentConversationId);
        button.addEventListener("click", () => loadConversation(conversation.id));
        recentChats.appendChild(button);
    }
}

async function loadConversation(id, force) {
    if (chatPending && !force) {
        return;
    }
    chatAccessMessage.textContent = "";
    try {
        const data = await readJson(await fetch("/api/chat/conversations/" + encodeURIComponent(id)));
        currentConversationId = data.conversation.id;
        conversationTitle.textContent = data.conversation.title;
        clearConversation(data.conversation.messages.length ? "" : "What would you like to talk about?");
        for (const message of data.conversation.messages) {
            appendChatMessage(
                message.text,
                message.role === "user" ? "user" : "assistant",
                message.image || null,
                message.video || null
            );
        }
        history.replaceState(null, "", "/chat.html?chat=" + encodeURIComponent(currentConversationId));
        await loadConversationList();
        chatMessages.scrollTop = chatMessages.scrollHeight;
    } catch (error) {
        chatAccessMessage.textContent = error.message;
    }
}

function startNewChat() {
    if (chatPending) {
        return;
    }
    currentConversationId = null;
    conversationTitle.textContent = "New chat";
    clearConversation();
    chatAccessMessage.textContent = "";
    history.replaceState(null, "", "/chat.html");
    for (const button of recentChats.querySelectorAll(".recent-chat")) {
        button.classList.remove("active");
    }
    chatInput.focus();
}

async function createConversation() {
    const data = await readJson(await fetch("/api/chat/conversations", { method: "POST" }));
    currentConversationId = data.conversation.id;
    conversationTitle.textContent = data.conversation.title;
    history.replaceState(null, "", "/chat.html?chat=" + encodeURIComponent(currentConversationId));
    return currentConversationId;
}

async function refreshAuthState() {
    const response = await fetch("/api/auth/me");
    let data;
    try {
        data = await response.json();
    } catch {
        throw new Error("Could not check your account.");
    }
    if (response.status === 401) {
        redirectToLogin();
        return;
    }
    if (!response.ok) {
        throw new Error(data.error || "Could not check your account.");
    }

    setUser(data.user, data.isAdmin === true);
    await Promise.all([loadChatQuota(), loadConversationList()]);
    const conversationId = new URLSearchParams(window.location.search).get("chat");
    if (conversationId) {
        await loadConversation(conversationId);
    } else {
        const firstChat = recentChats.querySelector(".recent-chat");
        if (firstChat) {
            await loadConversation(firstChat.dataset.conversationId);
        } else {
            startNewChat();
        }
    }
}

newChatButton.addEventListener("click", startNewChat);

logoutButton.addEventListener("click", async () => {
    try {
        const response = await fetch("/api/auth/logout", { method: "POST" });
        await readJson(response);
        window.location.assign("/");
    } catch (error) {
        chatAccessMessage.textContent = error.message;
    }
});

// Listen for keydown events on the chat textarea
chatInput.addEventListener("keydown", function(event) {
    if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        chatForm.requestSubmit();
    }
});

// --- Modern Pill Composer, Plus Menu, Screenshot Paste & File/Image Uploads ---
const attachButton = document.getElementById("attachButton");
const fileInput = document.getElementById("fileInput");
const fileAttachmentPreview = document.getElementById("fileAttachmentPreview");
const fileNameText = document.getElementById("fileNameText");
const removeFileBtn = document.getElementById("removeFileBtn");
const micButton = document.getElementById("micButton");

let attachedFileContent = null;
let attachedFileName = null;
let attachedImageDataUrl = null;
let plusMenu = null;

function setupModernComposerUI() {
    if (!chatForm || !chatInput) return;

    chatInput.placeholder = "Message GEMA AI or ask it to generate an image or video...";
    chatInput.rows = 1;
    chatInput.style.resize = "none";
    chatInput.style.overflowY = "hidden";

    // Auto-grow textarea height smoothly
    chatInput.addEventListener("input", () => {
        chatInput.style.height = "auto";
        chatInput.style.height = Math.min(chatInput.scrollHeight, 160) + "px";
    });

    // Build Plus (+) Dropdown Menu with 3 options
    if (attachButton) {
        const menuWrapper = document.createElement("div");
        menuWrapper.style.position = "relative";
        menuWrapper.style.display = "inline-flex";
        menuWrapper.style.alignItems = "center";

        attachButton.parentNode.insertBefore(menuWrapper, attachButton);
        menuWrapper.appendChild(attachButton);

        plusMenu = document.createElement("div");
        plusMenu.id = "plusActionMenu";
        plusMenu.style.display = "none";
        plusMenu.style.position = "absolute";
        plusMenu.style.bottom = "calc(100% + 10px)";
        plusMenu.style.left = "0";
        plusMenu.style.minWidth = "210px";
        plusMenu.style.background = "#181926";
        plusMenu.style.border = "1px solid rgba(139, 92, 246, 0.35)";
        plusMenu.style.borderRadius = "14px";
        plusMenu.style.padding = "6px";
        plusMenu.style.boxShadow = "0 12px 30px rgba(0, 0, 0, 0.45)";
        plusMenu.style.zIndex = "100";
        plusMenu.style.flexDirection = "column";
        plusMenu.style.gap = "4px";

        const options = [
            {
                icon: "🖼️",
                label: "Upload an image",
                accept: "image/*"
            },
            {
                icon: "📄",
                label: "Choose a document",
                accept: ".pdf,.doc,.docx,.txt,.md,.csv,.rtf"
            },
            {
                icon: "📁",
                label: "Choose a file",
                accept: "*/*"
            }
        ];

        options.forEach(opt => {
            const item = document.createElement("button");
            item.type = "button";
            item.style.display = "flex";
            item.style.alignItems = "center";
            item.style.gap = "10px";
            item.style.width = "100%";
            item.style.padding = "9px 12px";
            item.style.background = "transparent";
            item.style.border = "none";
            item.style.borderRadius = "10px";
            item.style.color = "#f1f5f9";
            item.style.fontSize = "13.5px";
            item.style.cursor = "pointer";
            item.style.textAlign = "left";
            item.innerHTML = `<span>${opt.icon}</span><span>${opt.label}</span>`;

            item.addEventListener("mouseenter", () => {
                item.style.background = "rgba(139, 92, 246, 0.2)";
            });
            item.addEventListener("mouseleave", () => {
                item.style.background = "transparent";
            });
            item.addEventListener("click", (e) => {
                e.stopPropagation();
                plusMenu.style.display = "none";
                if (fileInput) {
                    fileInput.accept = opt.accept;
                    fileInput.click();
                }
            });

            plusMenu.appendChild(item);
        });

        menuWrapper.appendChild(plusMenu);

        // Close dropdown when clicking anywhere else
        document.addEventListener("click", (e) => {
            if (plusMenu && !menuWrapper.contains(e.target)) {
                plusMenu.style.display = "none";
            }
        });
    }
}

setupModernComposerUI();

if (attachButton) {
    attachButton.addEventListener("click", (e) => {
        e.stopPropagation();
        if (plusMenu) {
            const isOpen = plusMenu.style.display === "flex";
            plusMenu.style.display = isOpen ? "none" : "flex";
        } else if (fileInput) {
            fileInput.click();
        }
    });
}

function handleSelectedFile(file) {
    if (!file) return;

    attachedFileName = file.name || "screenshot.png";
    const reader = new FileReader();
    const isImage = file.type.startsWith("image/");

    reader.onload = function(e) {
        if (isImage) {
            attachedImageDataUrl = e.target.result;
            attachedFileContent = e.target.result;
            fileNameText.innerHTML = `<img src="${attachedImageDataUrl}" alt="Preview" style="height:24px;width:24px;object-fit:cover;border-radius:4px;vertical-align:middle;margin-right:6px;"> ${attachedFileName}`;
        } else {
            attachedImageDataUrl = null;
            attachedFileContent = e.target.result;
            fileNameText.textContent = `📄 ${attachedFileName}`;
        }
        fileAttachmentPreview.style.display = "inline-flex";
        chatInput.required = false;
        chatSendButton.disabled = false;
    };

    if (!isImage && (file.type.startsWith("text/") || attachedFileName.match(/\.(js|py|html|css|json|md|txt|csv)$/i))) {
        reader.readAsText(file);
    } else {
        reader.readAsDataURL(file);
    }
}

if (fileInput) {
    fileInput.addEventListener("change", (event) => {
        const file = event.target.files[0];
        handleSelectedFile(file);
    });
}

// Allow pasting a screenshot directly (Ctrl+V / Cmd+V) into the typing box
chatInput.addEventListener("paste", (event) => {
    const items = event.clipboardData?.items;
    if (!items) return;

    for (const item of items) {
        if (item.type.startsWith("image/")) {
            event.preventDefault();
            const blob = item.getAsFile();
            if (blob) {
                const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
                const screenshotFile = new File([blob], `screenshot-${timestamp}.png`, { type: blob.type });
                handleSelectedFile(screenshotFile);
            }
            break;
        }
    }
});

if (removeFileBtn) {
    removeFileBtn.addEventListener("click", () => {
        clearAttachedFile();
    });
}

function clearAttachedFile() {
    attachedFileContent = null;
    attachedFileName = null;
    attachedImageDataUrl = null;
    if (fileInput) fileInput.value = "";
    if (fileAttachmentPreview) fileAttachmentPreview.style.display = "none";
    chatInput.required = true;
}


// --- Voice-to-Text (Microphone) Logic ---
let recognition = null;

if ('webkitSpeechRecognition' in window || 'SpeechRecognition' in window) {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    recognition = new SpeechRecognition();
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.lang = 'en-US';

    recognition.onstart = () => {
        if (micButton) {
            micButton.classList.add("recording");
            micButton.title = "Listening... Speak now";
        }
        chatInput.placeholder = "Listening for voice note...";
    };

    recognition.onresult = (event) => {
        let transcript = "";
        for (let i = event.resultIndex; i < event.results.length; ++i) {
            transcript += event.results[i][0].transcript;
        }
        chatInput.value = transcript;
    };

    recognition.onerror = (event) => {
        console.error("Speech recognition error", event.error);
        stopMic();
    };

    recognition.onend = () => {
        stopMic();
    };
} else if (micButton) {
    micButton.style.display = "none";
}

function stopMic() {
    if (micButton) {
        micButton.classList.remove("recording");
        micButton.title = "Voice note";
    }
    chatInput.placeholder = "Message GEMA AI or ask it to generate an image or video...";
}

if (micButton) {
    micButton.addEventListener("click", () => {
        if (!recognition) {
            alert("Speech recognition is not supported in your browser.");
            return;
        }
        if (micButton.classList.contains("recording")) {
            recognition.stop();
            stopMic();
        } else {
            chatInput.value = "";
            recognition.start();
        }
    });
}

// --- Helper: Detect Image Prompts & Show/Remove Loaders ---
function isImageGenerationPrompt(text) {
    if (!text) return false;
    return /\b(generate|create|draw|sketch|paint|render|make|design)\b.*\b(image|picture|photo|illustration|art|logo|drawing|portrait|wallpaper)\b/i.test(text)
        || /^\/(image|img|draw)\b/i.test(text.trim());
}

function appendLoadingIndicator(isImageRequest) {
    const emptyState = chatMessages.querySelector(".chat-empty");
    if (emptyState) {
        emptyState.remove();
    }

    const wrapper = document.createElement("div");
    wrapper.id = "activePendingLoader";
    wrapper.className = "chat-message chat-message-assistant";

    if (isImageRequest) {
        wrapper.innerHTML = `
            <div class="gema-sketch-loader">
                <div class="gema-sketch-shimmer"></div>
                <div class="gema-sketch-icon">✏️</div>
                <p class="gema-sketch-label">Sketching out your image...</p>
            </div>
        `;
    } else {
        wrapper.innerHTML = `
            <div class="gema-thinking-stars" aria-label="GEMA AI is thinking">
                <span class="gema-star">✦</span>
                <span class="gema-star">✦</span>
                <span class="gema-star">✦</span>
            </div>
        `;
    }

    chatMessages.appendChild(wrapper);
    chatMessages.scrollTop = chatMessages.scrollHeight;
}

function removeLoadingIndicator() {
    const existingLoader = document.getElementById("activePendingLoader");
    if (existingLoader) {
        existingLoader.remove();
    }
}


// --- Form Submit Handler ---
chatForm.addEventListener("submit", async event => {
    event.preventDefault();
    
    const userTypedText = chatInput.value.trim();
    if (!userTypedText && !attachedFileContent) return;

    if (!currentUser
        || !chatQuota
        || (!chatQuota.unlimited && chatQuota.remaining === 0)
        || chatPending) {
        return;
    }

    const previewImageToSend = attachedImageDataUrl;
    const isImagePrompt = isImageGenerationPrompt(userTypedText);
    const messageToSend = attachedFileContent
        ? (attachedImageDataUrl
            ? `[Attached Image: ${attachedFileName}]\n${userTypedText || "Please analyze this screenshot/image."}`
            : `[Attached File: ${attachedFileName}]\n\`\`\`\n${attachedFileContent}\n\`\`\`\n\n${userTypedText || "Please read and analyze this file."}`)
        : userTypedText;

    chatPending = true;
    appendChatMessage(
        userTypedText || `[Attached: ${attachedFileName}]`,
        "user",
        previewImageToSend
    );
    
    // Reset input box and clear attachment preview chip
    chatInput.value = "";
    chatInput.style.height = "auto";
    clearAttachedFile();
    renderChatControls();

    // Show either the sketching animation or the 3 blinking stars
    appendLoadingIndicator(isImagePrompt);

    try {
        const conversationId = currentConversationId || await createConversation();
        const response = await fetch("/api/chat", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                message: messageToSend,
                image: previewImageToSend,
                conversationId
            })
        });
        const data = await response.json();
        removeLoadingIndicator();

        if (data.usage) {
            updateChatQuota(data.usage);
        }
        if (!response.ok) {
            throw new Error(data.error || "Could not send your message.");
        }
        conversationTitle.textContent = data.conversation.title;
        
        // Renders text and any generated image or video together when ready
        appendChatMessage(data.message, "assistant", data.image || null, data.video || null);
         
        try {
            await loadConversationList();
        } catch (error) {
            recentStatus.textContent = error.message;
        }
        try {
            await loadChatQuota();
        } catch (error) {
            chatAccessMessage.textContent = error.message;
        }
    } catch (error) {
        removeLoadingIndicator();
        let submitError = error.message;
        if (currentConversationId) {
            await loadConversation(currentConversationId, true);
        }
        try {
            await loadChatQuota();
        } catch (quotaError) {
            submitError += " " + quotaError.message;
        }
        chatAccessMessage.textContent = submitError;
    } finally {
        removeLoadingIndicator();
        chatPending = false;
        renderChatControls();
        if (!chatInput.disabled) {
            chatInput.focus();
        }
    }
});

refreshAuthState().catch(error => {
    setUser(null);
    chatAccessMessage.textContent = error.message;
});

renderChatControls();


// Mobile menu toggle handling
const mobileMenuToggle = document.getElementById("mobileMenuToggle");
const sidebar = document.querySelector(".sidebar");

if (mobileMenuToggle && sidebar) {
    mobileMenuToggle.addEventListener("click", () => {
        sidebar.classList.toggle("mobile-open");
    });

    newChatButton.addEventListener("click", () => {
        sidebar.classList.remove("mobile-open");
    });

    recentChats.addEventListener("click", (e) => {
        if (e.target.classList.contains("recent-chat")) {
            sidebar.classList.remove("mobile-open");
        }
    });
}
