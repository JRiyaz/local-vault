document.addEventListener('DOMContentLoaded', () => {
    // 1. Autofill Button Logic
    document.getElementById('btnAutofill').addEventListener('click', async () => {
        let [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab) return;
        
        const domain = new URL(tab.url).host; 
        chrome.storage.local.get([domain], (result) => {
            if (result[domain]) {
                chrome.scripting.executeScript({
                    target: { tabId: tab.id },
                    func: (user, pass) => {
                        const passFields = document.querySelectorAll('input[type="password"]');
                        if (passFields.length > 0) {
                            passFields[0].value = pass;
                            const form = passFields[0].closest('form');
                            if (form) {
                                const userField = form.querySelector('input[type="text"], input[type="email"]');
                                if (userField) userField.value = user;
                            }
                        } else {
                            alert("No password field found on this HTML page.");
                        }
                    },
                    args: [result[domain].username, result[domain].password]
                }, () => {
                    // Catch the error if the page is restricted or an error page
                    if (chrome.runtime.lastError) {
                        alert("Cannot inject autofill here. This is likely a restricted browser page or a native popup.");
                    }
                });
            } else {
                alert("No credentials saved for " + domain);
            }
        });
    });

    // 2. Save Button Logic
    document.getElementById('btnSave').addEventListener('click', async () => {
        let [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab) return;
        
        const domain = new URL(tab.url).host; 

        chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: () => {
                const passFields = document.querySelectorAll('input[type="password"]');
                if (passFields.length > 0 && passFields[0].value) {
                    const form = passFields[0].closest('form');
                    let u = '';
                    if (form) {
                        const userField = form.querySelector('input[type="text"], input[type="email"]');
                        if (userField) u = userField.value;
                    }
                    return { username: u, password: passFields[0].value };
                }
                return null;
            }
        }, (injectionResults) => {
            // Catch the error if the page is restricted or an error page
            if (chrome.runtime.lastError) {
                alert("Cannot read inputs from this page. If this is a native browser prompt, use the Manage Passwords page to add it manually.");
                return;
            }

            if (injectionResults && injectionResults[0].result) {
                const { username, password } = injectionResults[0].result;
                const data = {};
                data[domain] = { username, password };
                chrome.storage.local.set(data, () => {
                    const btn = document.getElementById('btnSave');
                    btn.textContent = "Saved!";
                    btn.style.background = "#10b981";
                    setTimeout(() => {
                        btn.textContent = "Save from form inputs";
                        btn.style.background = "#3b82f6";
                    }, 1500);
                });
            } else {
                alert("Please type a password into the HTML website form first before clicking Save.");
            }
        });
    });

    // 3. Open Management Page
    document.getElementById('btnManage').addEventListener('click', () => {
        chrome.runtime.openOptionsPage();
    });
});
