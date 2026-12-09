//go:build !windows

package main

import "fmt"

// Установка есть только в Windows; в Linux этот код нужен для тестов хоста.

func runInstall() int {
	fmt.Println(L("", "onlyWindows"))
	return 1
}

func runUninstall() int { return runInstall() }
