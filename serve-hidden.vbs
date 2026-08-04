' Taste Vault — serve the gallery on http://localhost:4610 with no console window.
' Dropped in the Startup folder so the vault is always available after logon.
' Edit the path below if you move the repo.
Dim sh
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "C:\dev\taste-vault"
' 0 = hidden window, False = don't wait. Serves the repo folder on port 4610.
sh.Run "python -m http.server 4610", 0, False
