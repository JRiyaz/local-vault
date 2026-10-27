function loadPasswords() {
    chrome.storage.local.get(null, (items) => {
        const table = document.getElementById('vaultTable');
        table.innerHTML = '<tr><th>Domain / IP:Port</th><th>Username</th><th>Password</th><th>Actions</th></tr>';
        
        for (const [domain, data] of Object.entries(items)) {
            const tr = document.createElement('tr');
            
            // Domain is now an editable input
            const tdDomain = document.createElement('td');
            const inputDomain = document.createElement('input');
            inputDomain.type = 'text';
            inputDomain.value = domain;
            tdDomain.appendChild(inputDomain);
            
            const tdUser = document.createElement('td');
            const inputUser = document.createElement('input');
            inputUser.type = 'text';
            inputUser.value = data.username;
            tdUser.appendChild(inputUser);

            const tdPass = document.createElement('td');
            const wrapper = document.createElement('div');
            wrapper.className = 'pass-wrapper';
            
            const inputPass = document.createElement('input');
            inputPass.type = 'password';
            inputPass.value = data.password;
            
            const btnToggle = document.createElement('button');
            btnToggle.className = 'toggle-btn';
            btnToggle.textContent = 'Show';
            btnToggle.onclick = () => {
                if (inputPass.type === 'password') {
                    inputPass.type = 'text';
                    btnToggle.textContent = 'Hide';
                } else {
                    inputPass.type = 'password';
                    btnToggle.textContent = 'Show';
                }
            };

            wrapper.appendChild(inputPass);
            wrapper.appendChild(btnToggle);
            tdPass.appendChild(wrapper);

            const tdActions = document.createElement('td');
            const btnUpdate = document.createElement('button');
            btnUpdate.textContent = 'Update';
            btnUpdate.onclick = () => {
                const newDomain = inputDomain.value.trim();
                const updateObj = {};
                updateObj[newDomain] = { username: inputUser.value, password: inputPass.value };
                
                if (newDomain !== domain) {
                    // Domain was changed: save new entry, delete old entry
                    chrome.storage.local.set(updateObj, () => {
                        chrome.storage.local.remove(domain, () => {
                            btnUpdate.textContent = 'Saved!';
                            setTimeout(() => loadPasswords(), 1000); // Reload table to reset state
                        });
                    });
                } else {
                    // Standard update
                    chrome.storage.local.set(updateObj, () => {
                        btnUpdate.textContent = 'Saved!';
                        setTimeout(() => btnUpdate.textContent = 'Update', 1500);
                    });
                }
            };
            
            const btnDelete = document.createElement('button');
            btnDelete.textContent = 'Delete';
            btnDelete.className = 'danger';
            btnDelete.onclick = () => {
                chrome.storage.local.remove(domain, () => loadPasswords());
            };

            tdActions.appendChild(btnUpdate);
            tdActions.appendChild(btnDelete);

            tr.appendChild(tdDomain);
            tr.appendChild(tdUser);
            tr.appendChild(tdPass);
            tr.appendChild(tdActions);
            table.appendChild(tr);
        }
    });
}

// Logic for adding a new credential manually
document.getElementById('btnAdd').addEventListener('click', () => {
    const domain = document.getElementById('newDomain').value.trim();
    const username = document.getElementById('newUsername').value.trim();
    const password = document.getElementById('newPassword').value;

    if (!domain || !password) {
        alert('Domain and Password are required.');
        return;
    }

    const data = {};
    data[domain] = { username, password };
    
    chrome.storage.local.set(data, () => {
        document.getElementById('newDomain').value = '';
        document.getElementById('newUsername').value = '';
        document.getElementById('newPassword').value = '';
        loadPasswords();
    });
});

document.addEventListener('DOMContentLoaded', loadPasswords);
