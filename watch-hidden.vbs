' Taste Vault watcher — hidden launcher.
' Runs `node watch.js "<folder>"` with no console window, in the user's session
' (so the `claude` CLI finds its login). Wired to run at logon by the
' TasteVaultWatcher scheduled task. Edit the paths below if you move the repo.
Dim sh, repo, folder
repo   = "C:\dev\taste-vault"
folder = repo & "\Taste examples"
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = repo
' 0 = hidden window, False = don't wait
sh.Run "node watch.js """ & folder & """", 0, False
