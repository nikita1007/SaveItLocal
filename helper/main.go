// SaveItLocal для Windows — один .exe:
//
//	двойной щелчок (без аргументов) — установка/обновление в %LOCALAPPDATA%\SaveItLocal;
//	chrome-extension://… — браузер запустил его как хост Native Messaging;
//	uninstall — удаление (так его вызывает «Приложения» Windows).
package main

import (
	"os"
	"strings"
)

func main() {
	mode := "install"
	if len(os.Args) > 1 {
		a := os.Args[1]
		switch {
		case strings.HasPrefix(a, "chrome-extension://"), a == "host":
			mode = "host"
		case a == "uninstall", a == "/uninstall":
			mode = "uninstall"
		}
	}
	switch mode {
	case "host":
		os.Exit(runHost(os.Stdin, os.Stdout))
	case "uninstall":
		os.Exit(runUninstall())
	default:
		os.Exit(runInstall())
	}
}
