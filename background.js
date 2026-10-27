chrome.webRequest.onAuthRequired.addListener(
    (details, callback) => {
        const domain = new URL(details.url).host;
        
        chrome.storage.local.get([domain], (result) => {
            if (result[domain]) {
                // Silently inject credentials into the native browser popup
                callback({
                    authCredentials: {
                        username: result[domain].username,
                        password: result[domain].password
                    }
                });
            } else {
                callback();
            }
        });
    },
    { urls: ["<all_urls>"] },
    ["asyncBlocking"]
);
