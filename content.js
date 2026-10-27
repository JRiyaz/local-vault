const domain = window.location.hostname;

// Feature 1: Ask to autofill credentials if they exist
chrome.storage.local.get([domain], function(result) {
    if (result[domain]) {
        if (confirm(`Autofill saved credentials for ${domain}?`)) {
            const { username, password } = result[domain];
            
            const passFields = document.querySelectorAll('input[type="password"]');
            if (passFields.length > 0) {
                passFields[0].value = password;
                
                const form = passFields[0].closest('form');
                if (form) {
                    const userField = form.querySelector('input[type="text"], input[type="email"]');
                    if (userField) {
                        userField.value = username;
                    }
                }
            }
        }
    }
});

// Feature 2: Option to save or update passwords on submit
document.addEventListener('submit', function(e) {
    const passFields = document.querySelectorAll('input[type="password"]');
    if (passFields.length > 0) {
        const password = passFields[0].value;
        if (!password) return; 

        const form = passFields[0].closest('form');
        let username = '';
        if (form) {
            const userField = form.querySelector('input[type="text"], input[type="email"]');
            if (userField) {
                username = userField.value;
            }
        }

        chrome.storage.local.get([domain], function(result) {
            const existing = result[domain];
            
            if (!existing || existing.password !== password) {
                const action = existing ? "update" : "save";
                if (confirm(`Do you want to ${action} the password for ${domain}?`)) {
                    const data = {};
                    data[domain] = { username: username, password: password };
                    
                    chrome.storage.local.set(data, () => {
                        console.log(`Credentials for ${domain} saved locally.`);
                    });
                }
            }
        });
    }
});

